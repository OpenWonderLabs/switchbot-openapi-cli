import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatError } from '../lib/error-messages.js';


describe('formatError', () => {

  it('offers a choice between scanning and clicking in a private terminal', () => {
    assert.match(formatError('auth-not-configured'), /switchbot auth qr[\s\S]*private terminal.*Scan.*click/);
  });

  it('keeps retry advice usable for a failed legacy login', () => {
    assert.match(formatError('auth-login-failed'), /switchbot auth --help.*switchbot auth login.*private terminal/);
  });

  it('throws for unknown key', () => {
    assert.throws(() => formatError('no-such-key'), Error);
  });
});
