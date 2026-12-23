import fs from 'node:fs';
import { readConfigForUpdate, writeConfigFile, writeCredentials } from './files.js';
import { readStoreFields, sameFields, selectCredentialStore, type CredentialFields, type CredentialStore, type CredentialBundle } from './keychain.js';
import { CredentialScopeChangedError, destinationRevision, readCredentialScope, type CredentialScope } from './scope.js';
import { assertCredentialStore, commitCredentialChange } from './change.js';

/** Session-only snapshot: never serialize this object into a report or log. */
export interface CredentialTarget {
  profile: string;
  scope: CredentialScope;
  store?: CredentialStore;
  fields: CredentialFields;
  file?: ReturnType<typeof readConfigForUpdate>;
  fileExists?: boolean;
}

export async function captureCredentialTarget(profile: string, ignoreConfig = false, selected?: CredentialStore): Promise<CredentialTarget> {
  const scope = readCredentialScope(profile, ignoreConfig);
  const store = scope.explicit ? undefined : selected ?? await selectCredentialStore();
  if (store) assertCredentialStore(scope, store);
  const target: CredentialTarget = { profile, scope, store, fields: { token: null, secret: null } };
  if (!store || store.name === 'file') {
    target.file = readConfigForUpdate(scope.file);
    target.fileExists = !!fs.lstatSync(scope.file, { throwIfNoEntry: false });
    target.fields = { token: target.file.token ?? null, secret: target.file.secret ?? null };
  } else target.fields = await readStoreFields(store, profile);
  if (destinationRevision(scope) !== scope.revision || readCredentialScope(profile, ignoreConfig).file !== scope.file) throw new CredentialScopeChangedError();
  return target;
}

/** Called inside the writer lock; the commit rechecks path/revision/lock after this await. */
export async function assertCredentialTarget(target: CredentialTarget): Promise<void> {
  if (target.store) {
    const selected = await selectCredentialStore();
    if (selected.name !== target.store.name) throw new CredentialScopeChangedError();
    assertCredentialStore(target.scope, selected);
  }
  if (!await targetUnchanged(target)) throw new CredentialScopeChangedError();
}

export function fileTargetUnchanged(target: CredentialTarget): boolean {
  const file = readConfigForUpdate(target.scope.file);
  return !!fs.lstatSync(target.scope.file, { throwIfNoEntry: false }) === target.fileExists &&
    JSON.stringify(file) === JSON.stringify(target.file);
}

export async function targetUnchanged(target: CredentialTarget): Promise<boolean> {
  if (target.file) return fileTargetUnchanged(target);
  return sameFields(target.fields, await readStoreFields(target.store!, target.profile));
}

export async function saveCredentialTarget(target: CredentialTarget, credentials: CredentialBundle & { accountName?: string }, beginCommit?: () => void) {
  const backend = target.store?.name ?? 'file';
  return commitCredentialChange(target.scope, backend === 'file' ? 'file' : 'keychain', async () => {
    if (target.store) await target.store.set(target.profile, credentials, target.fields);
    else writeCredentials(target.scope.file, credentials.token, credentials.secret, { accountName: credentials.accountName });
    return { ...target, fields: { token: credentials.token, secret: credentials.secret },
      ...(target.file && { file: readConfigForUpdate(target.scope.file), fileExists: true }) };
  }, {
    validate: () => assertCredentialTarget(target), beginCommit,
    unchanged: () => targetUnchanged(target),
    owner: { store: backend, profile: target.profile },
  });
}

/** Restore the original file, including partial fields and account metadata. */
export async function restoreCredentialTarget(target: CredentialTarget, installed: CredentialFields): Promise<void> {
  if (target.file) {
    if (target.fileExists) writeConfigFile(target.scope.file, target.file);
    else fs.rmSync(target.scope.file, { force: true });
  } else if (target.fields.token === null && target.fields.secret === null) {
    await target.store!.delete(target.profile);
  } else if (target.fields.token !== null && target.fields.secret !== null) {
    await target.store!.set(target.profile, { token: target.fields.token, secret: target.fields.secret }, installed);
  } else {
    throw new Error('Install rollback incomplete: the original keychain had partial credentials; verify the destination before restoring it.');
  }
}
