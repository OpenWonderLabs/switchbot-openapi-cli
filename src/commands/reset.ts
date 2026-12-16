import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import chalk from 'chalk';
import { isJsonMode, printJson, exitWithError } from '../utils/output.js';
import { isDryRun, getConfigPath } from '../utils/flags.js';
import { selectCredentialStore, readStoreFields, sameFields, type CredentialStore } from '../credentials/keychain.js';
import { credentialProfileName } from '../credentials/files.js';
import { listProfiles } from '../config.js';
import { getActiveProfile } from '../lib/request-context.js';
import { resetListCache, resetStatusCache } from '../devices/cache.js';
import { assertCredentialStore, commitCredentialChange, CredentialMutationUncertainError, CredentialSyncError, unlinkCredentialAlias } from '../credentials/change.js';
import { configCacheDir, profileCacheDir, readCredentialScope, CredentialScopeChangedError } from '../credentials/scope.js';
import { idempotencyCache } from '../lib/idempotency.js';
import { resolveDeviceHistoryDir } from '../mcp/device-history.js';
import { getMetaFilePath } from '../devices/device-meta.js';

type ResetResult = {
  key: string;
  label: string;
  status: 'removed' | 'absent' | 'failed';
  error?: string;
  state?: CredentialSyncError['state'] | CredentialMutationUncertainError['state'];
};
type DataItem = { key: string; label: string; path: string };

function credentialFailure(target: Pick<ResetResult, 'key' | 'label'>, err: unknown): ResetResult {
  return {
    ...target, status: 'failed', error: err instanceof Error ? err.message : String(err),
    ...(err instanceof CredentialSyncError || err instanceof CredentialMutationUncertainError ? { state: err.state } : {}),
  };
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(`${question} [y/N] `, (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase() === 'y' || ans.trim().toLowerCase() === 'yes');
    });
  });
}

function removeItem(itemPath: string, directory = false): 'removed' | 'absent' {
  try {
    if (directory) fs.rmSync(itemPath, { recursive: true });
    else fs.unlinkSync(itemPath);
    return 'removed';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw err;
  }
}

function rejectSymlink(file: string): void {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to reset through a symbolic link: ${file}`);
  }
}

// In --config mode this file lives alongside arbitrary project data. A matching
// filename alone does not identify it as SwitchBot metadata.
function isDeviceMetadata(file: string): boolean {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const meta = JSON.parse(raw);
    return meta?.version === '1' && meta.devices !== null && typeof meta.devices === 'object' && !Array.isArray(meta.devices);
  } catch {
    return false;
  }
}

function planReset(profile: string, configOverride: string | undefined, keepCredentials: boolean) {
  const dataItems: DataItem[] = [];
  const metadata = getMetaFilePath();
  if (!configOverride || isDeviceMetadata(metadata)) {
    dataItems.push({ key: 'device-meta', label: 'Device metadata', path: metadata });
  }
  const base = configOverride ? configCacheDir(configOverride) : profileCacheDir('default');
  const cacheDirs = [base];
  rejectSymlink(base);
  if (configOverride) {
    rejectSymlink(path.dirname(base));
  } else {
    const cache = path.join(base, 'cache');
    rejectSymlink(path.join(base, 'profiles'));
    rejectSymlink(cache);
    const history = resolveDeviceHistoryDir(profile);
    if (profile !== 'default') rejectSymlink(path.dirname(history));
    dataItems.push(
      { key: 'quota', label: 'Quota counter', path: path.join(base, 'quota.json') },
      { key: 'device-history', label: 'Device history', path: history },
      { key: 'audit', label: 'Audit log', path: path.join(base, 'audit.log') },
    );
    // Keychain-only profiles may have cached data but no profiles/<name>.json.
    // Include legacy short hashes, not symlinks or other directories.
    if (fs.existsSync(cache)) {
      for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
        if (entry.isDirectory() && /^(?:[a-f0-9]{8}|[a-f0-9]{64})$/.test(entry.name)) {
          cacheDirs.push(path.join(cache, entry.name));
        }
      }
    }
  }
  for (const cacheDir of cacheDirs) {
    const hash = cacheDir === base ? '' : path.basename(cacheDir);
    const suffix = hash ? `:${hash}` : '';
    const label = hash ? ` (profile cache ${hash.slice(0, 8)})` : '';
    dataItems.push(
      { key: `devices${suffix}`, label: `Devices list cache${label}`, path: path.join(cacheDir, 'devices.json') },
      { key: `status${suffix}`, label: `Status cache${label}`, path: path.join(cacheDir, 'status.json') },
    );
  }
  const profiles = new Map<string, string>();
  if (!configOverride && !keepCredentials) {
    profiles.set(credentialProfileName(profile), profile);
    for (const discovered of listProfiles()) {
      const name = credentialProfileName(discovered);
      if (name === 'default' && discovered !== name) {
        throw new Error('Move the conflicting legacy Windows profile out of profiles before resetting. Use --config to select just one file.');
      }
      if (!profiles.has(name)) profiles.set(name, discovered);
    }
  }
  const fileOnly = !keepCredentials && !profiles.has('default');
  return { profiles: [...profiles.values()], dataItems, fileOnly };
}

function statusIcon(status: ResetResult['status']): string {
  if (status === 'removed') return chalk.green('✓');
  if (status === 'absent')  return chalk.dim('–');
  return chalk.red('✗');
}

export function registerResetCommand(program: Command): void {
  program
    .command('reset')
    .description('Clear all local account data: credentials, cache, quota, history, and metadata')
    .option('-y, --yes', 'skip confirmation prompt')
    .option('--keep-credentials', 'preserve keychain/config credentials, only clear data files')
    .addHelpText('after', `
Without --config, reset deletes native credentials for the selected profile and profiles found on disk, and removes the default config file.
A default native entry is kept unless default is selected or discovered.
--profile does not limit deletion to one account. Preview with --dry-run before using --yes.
With --config, only the selected file and its local data are targeted, not the keychain.`)
    .action(async (opts: { yes?: boolean; keepCredentials?: boolean }) => {
      const profile = getActiveProfile() ?? 'default';
      const configOverride = getConfigPath();
      let plan;
      try {
        plan = planReset(profile, configOverride, Boolean(opts.keepCredentials));
      } catch (err) {
        exitWithError({ code: 1, kind: 'runtime', message: err instanceof Error ? err.message : String(err) });
      }
      const { profiles, dataItems, fileOnly } = plan;
      const overrideLabel = configOverride ? `Config file (${configOverride})` : 'Config file (config.json)';
      const dryRun = isDryRun();

      if (dryRun || !opts.yes) {
        const preview = profiles.map(p => `Credentials (${p})`);
        if (fileOnly) preview.push(overrideLabel);
        for (const item of dataItems) preview.push(item.label);
        if (dryRun) {
          if (isJsonMode()) {
            printJson({ dryRun: true, wouldDelete: preview });
          } else {
            console.error(chalk.dim('[dry-run] Would delete:'));
            for (const label of preview) console.error(chalk.dim(`  • ${label}`));
          }
          return;
        }

        console.error(chalk.yellow('This will permanently delete:'));
        for (const label of preview) console.error(`  • ${label}`);
        console.error('');
        const ok = await confirm('Continue?');
        if (!ok) {
          if (!process.stdin.isTTY) {
            if (isJsonMode()) {
              exitWithError({ code: 1, kind: 'runtime', message: 'Aborted (non-interactive terminal — pass --yes to skip confirmation).' });
            }
            console.error('Aborted (non-interactive terminal — pass --yes to skip confirmation).');
            process.exit(1);
          }
          console.error('Aborted.');
          return;
        }
      }

      const results: ResetResult[] = [];

      // A credential commit owns its cache cleanup too. Never retry a failed or
      // locked deletion in the subsequent data-only pass.
      const managedCaches = new Map<string, ResetResult['status']>();
      function recordCaches(dir: string, cleared: { devices: ResetResult['status']; status: ResetResult['status'] }) {
        managedCaches.set(path.join(dir, 'devices.json'), cleared.devices);
        managedCaches.set(path.join(dir, 'status.json'), cleared.status);
      }
      if (fileOnly) {
        const target = { key: 'config-file', label: overrideLabel };
        try {
          const scope = configOverride ? readCredentialScope() : readCredentialScope('default', true);
          // A --config alias of a native profile shares its state directory,
          // even though the inventory files live beside the override.
          if (scope.stateDir !== scope.cacheDir) {
            rejectSymlink(path.dirname(scope.stateDir));
            rejectSymlink(scope.stateDir);
          }
          const cleared = fs.lstatSync(scope.sourceFile, { throwIfNoEntry: false })?.isSymbolicLink()
            ? unlinkCredentialAlias(scope)
            : await commitCredentialChange(scope, 'deleted', () => removeItem(scope.sourceFile));
          recordCaches(scope.cacheDir, cleared);
          results.push({ ...target, status: cleared.result });
        } catch (err) {
          results.push(credentialFailure(target, err));
        }
      }
      if (profiles.length) {
        let selected: CredentialStore | undefined;
        for (const p of profiles) {
          const target = { key: `creds:${p}`, label: `Credentials (${p})` };
          try {
            const scope = readCredentialScope(p, true);
            rejectSymlink(scope.sourceFile);
            rejectSymlink(scope.cacheDir);
            const store = selected ??= await selectCredentialStore();
            assertCredentialStore(scope, store);
            const fields = await readStoreFields(store, p);
            const unchanged = async () => sameFields(fields, await readStoreFields(store, p));
            const cleared = await commitCredentialChange(scope, store.name === 'file' ? 'deleted' : 'keychain-delete', async () => {
              await store.delete(p);
              // The file backend preserves metadata; native backends can leave
              // an old fallback file. Both belong to this same transaction.
              try {
                removeItem(scope.sourceFile);
              } catch (err) {
                // The store has already changed. Publish the revision even if
                // the remaining config file requires manual cleanup.
                results.push({
                  key: `config-file:${p}`, label: `Config file (${p})`, status: 'failed',
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }, {
              validate: async () => { if (!await unchanged()) throw new CredentialScopeChangedError(); },
              unchanged, changesFile: true,
              owner: { store: store.name, profile: p },
            });
            recordCaches(scope.cacheDir, cleared);
            results.push({ ...target, status: 'removed' });
          } catch (err) {
            results.push(credentialFailure(target, err));
          }
        }
      }

      // A pending writer can prevent even resolving its scope. Don't sweep
      // account data we couldn't associate with a successful deletion.
      if (!results.some(r => r.status === 'failed')) {
        for (const item of dataItems) {
          const { key, label } = item;
          try {
            const status = managedCaches.get(item.path) ?? removeItem(item.path, key === 'device-history');
            results.push({ key, label, status });
          } catch (err) {
            results.push({ key, label, status: 'failed', error: err instanceof Error ? err.message : String(err) });
          }
        }
        // Credential commits evict only the affected account's primed credentials.
        if (!configOverride || opts.keepCredentials) {
          resetListCache();
          resetStatusCache();
        }
        if (!configOverride) idempotencyCache.clear();
      }

      if (isJsonMode()) {
        const failed = results.filter(r => r.status === 'failed').length;
        if (failed > 0) {
          exitWithError({
            code: 1,
            kind: 'runtime',
            message: `Reset completed with ${failed} error(s). Some items may need manual cleanup.`,
            extra: { results },
          });
        }
        printJson({ reset: true, results });
        return;
      }

      console.error('');
      for (const r of results) {
        const icon = statusIcon(r.status);
        const statusText = r.status === 'removed' ? chalk.green('removed')
          : r.status === 'absent' ? chalk.dim('not found')
          : chalk.red(`failed${r.error ? ': ' + r.error : ''}`);
        console.error(`  ${icon} ${r.label}: ${statusText}`);
      }

      const removed = results.filter(r => r.status === 'removed').length;
      const failed  = results.filter(r => r.status === 'failed').length;
      console.error('');

      if (failed > 0) {
        console.error(chalk.red(`Reset complete with ${failed} error(s). Some items may need manual cleanup.`));
        process.exit(1);
      } else {
        console.error(chalk.green(`Reset complete. ${removed} item(s) removed.`));
      }
    });
}
