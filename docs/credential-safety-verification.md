# Credential safety verification

Use one fixed candidate commit for Linux and native Windows evidence. Record its
full SHA, Node version, actual `process.platform`, passed and skipped test counts,
and the command exit codes. A helper protocol mock does not prove that an OS
keychain works. An unexecuted Windows job is pending, never a Windows pass.

## Isolation before every local check

On Linux, run builds, tests and packaging checks through the checked-in launcher:

```sh
node scripts/test-isolated.mjs --validate-only
node scripts/test-isolated.mjs npm run build
```

The launcher requires bubblewrap. It hides the real home, mounts the host root
and runtime read-only, permits writes only in the current worktree and temporary
fixtures, and isolates host network and D-Bus access. Before each command, an
independent temporary sentinel must reject a write and retain its original bytes.
HOME, user profile, XDG and app-data locations use a temporary directory;
inherited SwitchBot credentials are removed. Never fall back to an unisolated
invocation if this check fails.

Vitest also provides a disposable outer home per file. The install regression
creates its own fixture and rejects filesystem mutations outside that fixture;
its negative control must fail before an outside path is written. This protects
the regression independently of the launcher's environment.

## Short regression rerun

```sh
node scripts/test-isolated.mjs npm test -- tests/credentials/write-safety.test.ts tests/credentials/backends/strict-read.test.ts tests/install/default-steps.test.ts tests/auth/scan-session.test.ts tests/commands/credential-diagnostics.test.ts tests/mcp/profile-events.test.ts tests/build/test-isolation.test.ts
node scripts/test-isolated.mjs npm test -- tests/commands/scan-login.test.ts tests/commands/auth.test.ts tests/commands/reset.test.ts tests/commands/codex.test.ts
```

Run these commands sequentially: Vitest's global setup rebuilds `dist`.

| Area | Required executable assertions |
| --- | --- |
| Login/install ownership | Waiting login refuses an intervening install; rollback preserves a later login's fields and revision; failed publication reports rollback residue. |
| Strict native reads | Each field distinguishes present, empty, missing and read failure; cancellation, revision change and lock loss after an awaited read prevent writing. |
| Browser and JSON | An external edit during browser approval survives; successful explicit-config login retains `data.profile`, adds `target`, and uses envelope `1.2`. |
| Migration | Deletion rejects linked/shared sources; source replacement survives cleanup; copy-only migration leaves the unchanged source scope and its cache intact. |
| Uncertain mutations | Partial deletion or unreadable readback retains pending protection; old clients and MQTT stop; cache clear cannot publish uncertain storage. |
| Recovery | A complete pair must verify, both missing fields are explicit absence, partial fields remain blocked, and both caches must clear before publication. |
| Diagnostics | Revision/pending read failures produce exactly one redacted runtime JSON error and exit 1 for default, named and explicit-config startup/doctor. |
| Reset compatibility | Native deletion uses selected/discovered profiles; default file-only removal preserves the default native entry and `keychain:` guard. |

## Broader Linux checks

```sh
node scripts/test-isolated.mjs npm run test:all
node scripts/test-isolated.mjs npm run typecheck:all
node scripts/test-isolated.mjs npm run test:interface-contracts
node scripts/test-isolated.mjs npm run lint:md
node scripts/test-isolated.mjs npm run verify:release-gate
```

The release gate includes package installation. An offline run needs dependencies
from an independently prepared local fixture/cache. Record that provenance and
any optional host smoke skips; do not replace a failed install with a claimed pass.
Keep logs and machine-specific evidence outside tracked source files.

## Native Windows boundary

The `keychain-windows` job in `.github/workflows/keychain-matrix.yml` runs:

```powershell
node -e "if (process.platform !== 'win32') throw new Error('Native Windows required'); console.log(process.platform)"
npm ci
npm run build
npm run test:account-lifecycle
npm run smoke:keychain
```

Use a disposable authorized Windows runner account. The lifecycle suite includes
`scan-login.test.ts`: background PNG/status/confirm/cancel and expiry, same-profile
install interference, partial native fields, unreadable native storage, concurrent
login, cache synchronization failure, private browser confirmation, and MCP login
and invalidation. The child fixture asserts its real platform equals the parent's;
only HTTP, browser and OS helper boundaries are replaced with fictional data.

Linux PTY tests explicitly require Linux and `/usr/bin/script`. POSIX mode-bit
assertions and symlink cases have explicit Windows exclusions. Record their skips
separately. The existing `smoke:keychain` step uses actual native storage with
disposable dummy credentials; it is independent of the mocked lifecycle suite.
Do not run native smoke on a user's real keychain during local development.

## Remaining formal App acceptance

An authorized owner must verify the fixed candidate against the official App and
service: App scan and confirmation, official-link login, server-enforced single
code lifetime of 600 seconds, single-use redemption, region selection, OpenAPI
token exchange and signature verification, cancellation/expiry without saving,
and replacement consent for the selected account. Check the credential destination
and account isolation without recording tokens, secrets, QR contents or grants.
No live authorization or deployment is implied by the fixture test results.
