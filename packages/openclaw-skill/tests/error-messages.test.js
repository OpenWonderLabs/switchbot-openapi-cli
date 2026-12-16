import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatError } from '../lib/error-messages.js';


describe('formatError', () => {

  it('offers a choice between scanning and clicking in a private terminal', () => {
    assert.match(formatError('auth-not-configured', 'qr'), /switchbot auth qr[\s\S]*private terminal.*Scan.*click/);
  });

  it('does not guess a sign-in command without CLI capabilities', () => {
    const out = formatError('auth-not-configured');
    assert.match(out, /Fix:\s+npm install -g @switchbot\/openapi-cli@latest/);
    assert.doesNotMatch(out, /auth (qr|login)/);
  });

  it('does not suggest another login if credentials may already have been saved', () => {
    const out = formatError('auth-login-failed');
    assert.match(out, /CLI diagnostics.*--profile.*--config/);
    assert.match(out, /already.*saved/);
    assert.doesNotMatch(out, /auth (qr|login|logout)/);
  });

  it('throws for unknown key', () => {
    assert.throws(() => formatError('no-such-key'), Error);
  });
});
