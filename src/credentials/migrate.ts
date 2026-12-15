import fs from 'node:fs';
import { canonicalPath, parseConfigForUpdate, writeConfigFile } from './files.js';
import { commitCredentialChange } from './change.js';
import { captureCredentialTarget, assertCredentialTarget, targetUnchanged } from './target.js';
import { CredentialScopeChangedError, type CredentialScope } from './scope.js';
import { CredentialReadError, type CredentialStore } from './keychain.js';

export type MigrationSourceCleanup = 'kept' | 'deleted' | 'scrubbed';

export class MigrationSourceMissingError extends Error {
  constructor() { super('Source credential file not found. Select a profile with a readable credential file.'); }
}

function readSource(scope: CredentialScope, deleting: boolean) {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(scope.sourceFile); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new MigrationSourceMissingError();
    throw new CredentialReadError();
  }
  if (deleting && (stat.isSymbolicLink() || stat.nlink !== 1 || scope.stateDir !== scope.cacheDir)) {
    throw new Error('Refusing deletion migration through a symbolic link or shared account file. Use a regular source file owned by this profile.');
  }
  const file = canonicalPath(scope.sourceFile);
  if (file !== scope.file) throw new CredentialScopeChangedError();
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { throw new CredentialReadError(); }
  const document = parseConfigForUpdate(raw);
  return { stat, raw, document };
}

export async function migrateCredentials(profile: string, store: CredentialStore, deleteFile: boolean) {
  // Keep public sourceFile semantics tied to the user's selected profile entry.
  const target = await captureCredentialTarget(profile, true, store);
  const { scope } = target;
  if (store.name === 'file') {
    throw new Error('Native keychain unavailable; migration was not performed and the source file was kept.');
  }
  const source = readSource(scope, deleteFile);
  const { token, secret } = source.document;
  if (!token || !secret) throw new Error('Source file missing token or secret.');
  const assertSource = () => {
    const current = readSource(scope, deleteFile);
    if (current.stat.dev !== source.stat.dev || current.stat.ino !== source.stat.ino ||
        current.stat.mtimeMs !== source.stat.mtimeMs || current.stat.size !== source.stat.size || current.raw !== source.raw) {
      throw new CredentialScopeChangedError();
    }
  };
  let cleanup: MigrationSourceCleanup = 'kept';
  let cleanupFailed = false;
  await commitCredentialChange(scope, 'keychain', async () => {
    await store.set(profile, { token, secret }, target.fields);
    if (deleteFile) {
      try {
        // No await between the final identity/content check and cleanup.
        assertSource();
        const next = { ...source.document };
        delete next.token;
        delete next.secret;
        if (Object.keys(next).length) {
          writeConfigFile(scope.sourceFile, next);
          cleanup = 'scrubbed';
        } else {
          fs.unlinkSync(scope.sourceFile);
          cleanup = 'deleted';
        }
      } catch { cleanupFailed = true; }
    }
  }, {
    validate: async () => { await assertCredentialTarget(target); assertSource(); },
    unchanged: () => targetUnchanged(target),
    // Deletion migration rejected shared paths, so the file and native state
    // have one revision. Copy-only migration publishes only the native scope.
    changesFile: deleteFile,
    owner: { store: store.name, profile },
  });
  return { sourceFile: scope.sourceFile, cleanup: cleanup as MigrationSourceCleanup, cleanupFailed };
}
