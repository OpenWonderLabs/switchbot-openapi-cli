import { expect, it, vi } from 'vitest';
import { createScanSession } from '../../src/auth/scan-session.js';
import { CredentialSyncError, CredentialMutationUncertainError } from '../../src/credentials/change.js';

vi.mock('../../src/auth/scan-exchange.js', () => ({
  createScanChallenge: async () => ({ qrContent: 'fixture', qrToken: 'fixture', expiresAt: Date.now() + 600_000, pollMs: 600_000 }),
  pollScanChallenge: vi.fn(), redeemScanChallenge: vi.fn(),
}));

it.each([
  ['saved_unsynced', new CredentialSyncError()],
  ['verification_required', new CredentialMutationUncertainError()],
])('reports %s without declaring the scan connected', async (state, error) => {
  const session = await createScanSession({
    profile: 'fixture', isCurrent: () => true,
    save: async (_credentials, begin) => { begin(); throw error; },
  });
  session.requestConfirmation(async () => ({ token: 'fixture-token', secret: 'fixture-secret' }));
  expect((await session.confirm()).state).toBe(state);
  expect((await session.wait()).state).toBe(state);
});
