import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ERRORS, formatError } from '../lib/error-messages.js';

describe('codex-plugin ERRORS registry', () => {
  const EXPECTED_KEYS = [
    'auth-not-configured',
    'auth-login-failed',
    'token-expired',
    'credentials-invalid',
    'doctor-check-failed',
    'cli-not-installed',
    'cli-version-too-low',
  ];

  it('defines all required keys', () => {
    for (const key of EXPECTED_KEYS) {
      assert.ok(key in ERRORS, `missing key: ${key}`);
    }
  });

  it('each entry has reason, fix, and hint', () => {
    for (const [key, entry] of Object.entries(ERRORS)) {
      assert.ok(entry.reason, `${key}: missing reason`);
      assert.ok(entry.fix,    `${key}: missing fix`);
      assert.ok(entry.hint,   `${key}: missing hint`);
    }
  });
});

describe('formatError (codex-plugin)', () => {
  it('returns structured output for auth-login-failed', () => {
    const out = formatError('auth-login-failed');
    assert.match(out, /Error:/);
    assert.match(out, /Fix:/);
    assert.match(out, /Hint:/);
    assert.match(out, /Fix:\s+switchbot auth qr/);
    assert.match(out, /private terminal/);
  });

  for (const key of ['auth-not-configured', 'credentials-invalid', 'token-expired']) {
    it(`offers private QR sign-in without deleting credentials for ${key}`, () => {
      const message = formatError(key);
      assert.match(message, /switchbot auth qr/);
      assert.match(message, /private terminal/);
      assert.match(message, /private chat.*show the QR and official link directly/);
      assert.match(message, /Confirm before saving/);
      assert.doesNotMatch(message, /auth logout/);
    });
  }

  it('throws for unknown key', () => {
    assert.throws(() => formatError('no-such-key'), /unknown error key/);
  });
});
