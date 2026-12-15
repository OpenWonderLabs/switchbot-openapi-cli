#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { selectCredentialStore } from '../src/credentials/keychain.ts';
import { assertCredentialScope, readCredentialScope } from '../src/credentials/scope.ts';
import { captureCredentialTarget, saveCredentialTarget } from '../src/credentials/target.ts';

if (process.env.GITHUB_ACTIONS !== 'true') {
  throw new Error('Native keychain smoke requires an isolated GitHub Actions runner.');
}
const expected = { linux: 'secret-service', darwin: 'keychain', win32: 'credman' }[process.platform];
assert.ok(expected, `Unsupported keychain smoke platform: ${process.platform}`);
const store = await selectCredentialStore();
assert.equal(store.name, expected, 'Native keychain is required; file fallback is not a passing smoke.');
const profile = `ci-${randomUUID()}`;
const alias = profile.toUpperCase();
assert.equal(await store.get(profile), null);
try {
  const initial = { token: 'ci-dummy-token-A', secret: 'ci-dummy-secret-A' };
  await store.set(profile, initial);
  assert.deepEqual(await store.get(profile), initial);
  const replacement = { token: 'ci-dummy-token-B', secret: 'ci-dummy-secret-B' };
  if (process.platform === 'win32') {
    assert.deepEqual(await store.get(alias), initial);
    const previous = readCredentialScope(profile);
    await saveCredentialTarget(await captureCredentialTarget(alias), replacement);
    assert.throws(() => assertCredentialScope(previous, profile), /credentials changed/i);
    assert.equal(readCredentialScope(profile).requireKeychain, true);
    assert.deepEqual(await store.get(alias), replacement);
  } else {
    await store.set(profile, replacement);
  }
  assert.deepEqual(await store.get(profile), replacement);
  if (process.platform === 'win32') {
    await store.delete(alias);
    assert.deepEqual(await store.read(profile), { token: null, secret: null });
    assert.deepEqual(await store.read(alias), { token: null, secret: null });
  }
} finally {
  await store.delete(profile);
}
assert.equal(await store.get(profile), null);
console.log(JSON.stringify({ backend: store.name, checks: ['create', 'replace', 'delete'] }));
