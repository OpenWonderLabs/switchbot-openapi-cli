# Release pipeline

This document describes how `@switchbot/openapi-cli` goes from commit to npm
registry, and the invariants that keep the published artifact safe.

## Single publish source

There is exactly one way to produce the release artifact:

```text
npm run build          →  node scripts/build.mjs
```

Every script on the release path — `prepublishOnly`, `verify:pre-commit`,
`verify:pre-push`, `publish.yml`, `ci.yml/bundle-smoke`, `ci.yml/pack-install-smoke` —
calls `npm run build` by name. No job re-implements any of the steps, and no
other script writes to `dist/`.

### The five stages of `scripts/build.mjs`

| # | Stage | Script | Responsibility |
| --- | --- | --- | --- |
| 1 | clean | inline | remove `dist/` so nothing stale leaks into the tarball |
| 2 | typecheck | `tsc --noEmit` | all types must compile before we bundle |
| 3 | bundle | `scripts/bundle.mjs` | esbuild produces the single-file `dist/index.js` (shebang via `banner.js`) |
| 4 | copy-assets | `scripts/copy-assets.mjs` | copy `src/policy/{schema,examples}` → `dist/policy/...` |
| 5 | ensure-binary | `scripts/ensure-binary.mjs` | assert the shebang is present and `chmod 0755` on `dist/index.js` |

Each stage does exactly one thing. First non-zero exit aborts the build.

### Why `ensure-binary.mjs` is a guard, not a repair

The shebang (`#!/usr/bin/env node`) is injected at bundle time by
`scripts/bundle.mjs` via the esbuild `banner.js` option. `ensure-binary.mjs`
re-reads `dist/index.js` and **verifies** that the first bytes are the
expected shebang — if not, it exits non-zero with a pointer to the banner
config.

Previously, `copy-assets.mjs` silently **repaired** a missing shebang by
prepending it at the end of the build. That masked the root cause (a
change to the banner config would not surface at build time). The current
split is:

- `bundle.mjs` — *produces* the shebang via banner.
- `ensure-binary.mjs` — *asserts* the shebang exists. Never patches.

If anything ever drops the banner line, `npm run build` fails loudly at
stage 5 with a message pointing to `scripts/bundle.mjs`.

`npm pack` follows `"files": ["dist", "README.md", "LICENSE"]` in
`package.json`, so whatever ends up in `dist/` after stage 5 is what ships.

## Gates before `npm publish`

```mermaid
flowchart TD
  Commit["git commit"] --> Precommit["verify:pre-commit"]
  Push["git push"] --> Prepush["verify:pre-push = verify:release-gate"]
  PR["Pull request"] --> Lint["Markdown + workflow schema lint"]
  Lint --> Tests["CLI tests: Node 18/20/22/24<br/>Coverage thresholds: Node 24"]
  Lint --> Bootstrap["Native OpenClaw bootstrap"]
  PR --> Artifacts["Bundle / offline / pack-install smoke"]
  PR --> Keychain["Native credential checks<br/>Relevant source/test/config changes"]
  Release["Confirmed tag and full SHA dispatch"] --> Gate["verify:release-gate"]
  Gate --> Regression["Full npm test on exact release source"]
  Regression --> Validate["verify:release + root version/tag"]
  Validate --> Pack["Install exact tarballs and verify all hosts"]
  Pack --> Next["Bind release tag and publish verified files to next"]
  Next --> Registry["Reverify registry artifacts and all hosts"]
  Registry --> Latest["Advance npm latest"]
  Latest --> Published["Publish GitHub Release"]
```

`verify:pre-commit` builds and runs version/Codex regressions plus workspace
checks. `verify:pre-push` delegates to the release gate, including installed
package smokes. Publication additionally runs the complete root CLI suite;
passing PR checks are not a substitute for testing the exact release source.

CI covers Node 18/20/22/24. Node 24 runs `npm run test:coverage` and uploads
the report; other matrix entries run `npm test`. Existing coverage thresholds
remain blocking. All repository Markdown is checked with `npm run lint:md`.
Workflow schemas are validated with pinned
[check-jsonschema 0.39.0](https://pypi.org/project/check-jsonschema/0.39.0/)
and its bundled `vendor.github-workflows` schema, including `concurrency.queue`.
No floating remote schema or ignored validation error is required.

The credential matrix runs `npm run test:account-lifecycle` and then
`npm run smoke:keychain` on Linux, macOS, and Windows. The latter is restricted
to isolated GitHub Actions runners: it requires the expected native backend,
creates a unique dummy profile, verifies replacement, deletes it in `finally`,
and verifies absence. File fallback fails this gate. Linux shares the unlocked
D-Bus session; macOS temporarily changes and then restores the default keychain.
It uses no cloud credentials or device calls. The regression suite's mocked
backend tests are not evidence that native OS storage works.

The separate, manually dispatched hardware smoke remains opt-in. Its Bash
pipelines use `pipefail`; `jq -e` requires the expected JSON result shapes.
Empty history is valid, but failed CLI commands or error envelopes fail the run.

The pre-publish artifact gate runs
`scripts/smoke-pack-install.mjs`, which:

- Runs `npm pack` on the freshly-built tarball.
- Installs the tarball into a throwaway temp project.
- Executes `node_modules/.bin/switchbot --version` and compares the output to
  `package.json.version`.

If the shebang is missing, the bin entry is not marked executable, the version
drifts, or any deps are missing — the CLI fails to run and the smoke test exits
non-zero. `npm publish` does not run.

Claude metadata is also release-gated: the npm package version, its marketplace,
the embedded plugin manifest, and the root GitHub marketplace must agree.
`verify:release-gate` invokes `verify:release` after the build; the Claude package's
`prepack` guard independently rejects stale packaged metadata.

Codex and Claude pack-install smokes exercise installed manual credential helpers
with isolated dummy credentials. Codex checks both root and nested manifests for
a `hooks` key and rejects either layout's `.codex-plugin/hooks.json`. The Codex
temporary-prefix smoke registers and removes the exact installed package in an
isolated host home when Codex is available; `--require-host` makes absence fatal.

## Candidate publication, verification, and promotion

The release manager dispatches [Publish to npm](../.github/workflows/publish.yml)
from main with the confirmed release tag and the full candidate commit SHA.
The workflow starts from a dispatch on main and defaults to a read-only dry
run. A separate manual dispatch of
[the published smoke workflow](../.github/workflows/npm-published-smoke.yml)
only installs and verifies an exact version.

### Read-only rehearsal

Use an existing release tag and its commit for a rehearsal. This dispatch
rehearses v3.11.1.

```sh
gh workflow run publish.yml --ref main \
  -f release_tag=v3.11.1 \
  -f expected_sha=3e495db5e2c647708af501838922d38f9631f1da \
  -f dry_run=true
```

To verify rejection, repeat the dispatch with a different full SHA.
Inspect the preflight result and the skipped write jobs in the run. The
positive rehearsal downloads the archive by its immutable artifact ID
and verifies the archived manifest and tarballs in a separate read-only job.
When a historical tag predates the interface contract suite, the workflow
logs the narrower coverage and still runs that candidate's full tests
and artifact checks.

### Confirmed release

1. Prepare the version and changelog commit on main and get confirmation
   for the tag and full SHA. Dispatch with those exact values and
   `dry_run=false`. Formal publication requires the candidate SHA to match
   the main commit used for dispatch so npm provenance records that SHA.
   An existing tag must resolve to that commit. Older tagged commits can
   still be rehearsed in dry-run mode from a newer main.
   The root CLI and every package being uploaded require stable versions.
   Formal preflight rejects prereleases, including beta and RC versions,
   before tag creation or npm upload. Promotion enforces the same
   restriction independently before accessing the candidate's dist-tags.
2. The read-only job runs the candidate's locked install and interface
   contract suite, followed by the pinned workflow schema checks,
   Markdown lint, release gate, and full CLI test suite.
   It then assembles the five exact packages. A new package is packed
   once for upload. A previously published plugin is fetched at the
   candidate's manifest version and checked against npm's SHA-512.
3. The job installs those exact tarballs together in an isolated project,
   verifies their versions and entry points, and requires all four hosts
   to load their plugin and execute the local read-only MCP call. The
   artifact records the tag, commit, run, preflight attempt, package
   versions, files and digests.
4. After the preflight and artifact download check succeed, the workflow
   binds the Git tag and uploads the tested files to npm `next`. Both jobs download the
   preflight artifact by ID and check the manifest and file hashes
   before any write. The publish job uses the accepted tarballs directly.
5. The reusable smoke workflow verifies the uploaded candidate again.
   Its matrix checks the precise registry artifacts against the
   preflight digests. The required-host job tests all five installed
   packages together. Only after both checks pass does the promotion
   job advance `latest` for the new packages. The job rechecks their
   registry digests and confirms each new `latest` by reading it back.
   The final job rechecks the Git tag, npm digests, and `latest` for all
   newly uploaded packages before publicly creating
   the GitHub Release with a short summary, any specific breaking change,
   and a link to that version's changelog.

### Interrupted release

- Preflight failure or cancellation leaves public release state unchanged.
  Inspect the failing job and its log. Retry after resolving the failure.
- After upload begins, use **Re-run failed jobs** in the original workflow
  run. This keeps the tested artifact and confirmed commit. The publisher
  checks the registry digest and the matching upload receipt from an
  earlier attempt of that run. The receipt comes from an immutable
  GitHub artifact and identifies the package bytes and preflight.
  The publisher uploads missing versions and retains the outcome
  artifact when upload preparation reached that step.
- If the registry lists a version before its tarball can be downloaded,
  the installation jobs wait for it. If the wait expires or a host
  fails, retry the failed jobs after the dependency recovers. A later
  job can continue only with the same source and matching bytes.
- If promotion fails partway through, check
  `release-promotion-<attempt>` and the job log. The report identifies
  the failing stage, candidate SHA, original preflight digest, and exact
  packages. When the candidate evidence is valid, a failed registry
  digest check records the attempt before any tags are changed.
  A package can be `confirmed` at its target, `pending` at another
  version or with no tag, or `unknown` when the readback could not be
  verified. A readback failure can leave the last observed version in
  the report. Package tags can briefly differ while a release is incomplete.
- Use **Re-run failed jobs** in the original run to resume promotion
  with its preflight artifact, outcomes, and host evidence. The retry
  checks all new packages before writing, rechecks each pending package
  immediately before changing its tag, and skips packages already at the
  target. The final check reads every new package again. Digest and tag
  checks use separate empty npm caches so an unreachable registry stops
  promotion. GitHub Release stays gated until a successful attempt
  confirms every package at its target.
- After promotion, a GitHub Release failure can be retried in the same
  run. An existing public Release for the same tag is accepted once the
  candidate checks pass. A moved tag, changed candidate bytes, or a
  newer `latest` blocks progression. If the original evidence expired
  or is otherwise unavailable, stop and investigate the affected package
  versions. Recovery after root upload requires the original run and its
  evidence. If an upload completed before its receipt could be saved,
  the retry stops for that version.

Both the preflight and the registry verification require these host versions:

| Host | Pinned version | Required evidence |
| --- | --- | --- |
| Codex | 0.162.1 | Plugin load and local read-only MCP result |
| Claude Code | 2.1.238 | Plugin load and local read-only MCP result |
| Gemini CLI | 0.44.1 | Extension load and local read-only MCP result |
| OpenClaw | 2026.10.2 | Claude-bundle load and local read-only MCP result |

Runtime checks use dummy credentials and isolated state for the local
`device_history(mode="raw")` call. Host evidence identifies all five
package versions and records a concrete `devices` result for each host.

The `npm-candidate-publication` lock spans preflight, upload, promotion
and GitHub Release publication. Promotion also retains its own serial
group and checks all new versions against their current `latest` before
the first dist-tag write. The Actions lock covers this workflow's writers.
External writes can still interleave with a registry read and tag update.
npm applies each package's tag update separately and provides no transaction
across the batch. Independently published plugin tags are left alone. A
version uploaded to `next` can be installed explicitly while post-upload
validation is pending.

## Repository guardrails

Recommended repository settings: protect `main`, require pull requests, and
require the always-scheduled `Interface contracts`, Markdown, workflow-schema,
and Node test checks.
Do not require path-filtered credential jobs for every PR: documentation-only
changes would otherwise wait for checks that are never scheduled.
Repository administrators configure these protections separately. Before
enabling required checks, verify their exact names and that they run on both
code and documentation PRs. Before referencing an approval environment in
the workflow, configure it to accept dispatches from `main` and verify that
an independent reviewer can approve before the first release write.

### Interface contracts

Run `npm run test:interface-contracts` to verify the compiled CLI JSON
envelopes, OpenAPI device requests and responses, and MCP schemas and
compatibility. The suite also runs in the full Vitest regression. The
focused check fails if a required test is missing or skipped, or if a
test runs without making an assertion. Per-test counts also catch
removed assertions. Fixtures cite the project and upstream baselines.
For an intentional breaking change, update the expected behavior and
document the evidence, affected version, and migration in the same review.

## Invariants

Changes to the release pipeline must preserve these invariants:

1. **One command produces the release artifact.** `npm run build` is the
   only path that writes `dist/` for publish. `publish.yml`, `prepublishOnly`,
   `verify:pre-push`, and both `bundle-smoke` + `pack-install-smoke` jobs must
   all call it by name — never re-implement steps.

2. **One artifact is smoked.** `smoke:pack-install` always runs against the
   `dist/` that `npm run build` just produced. No other script writes to
   `dist/` between the build and the smoke.

3. **One failure mode per script.** `copy-assets.mjs` can fail because an
   asset is missing. `ensure-binary.mjs` can fail because the shebang is
   missing or the output is absent. No script silently repairs the output of
   another.

4. **Publication is candidate-first.** Every newly published root or plugin
   package uses `--tag next`; `latest` is only changed by the promotion job
   after its exact candidate has passed every required gate.

5. **Outcomes are authoritative.** The downstream smoke and promotion jobs use
   `release-candidate-outcomes`, never a bare registry-exists check, to
   distinguish a fresh publication from an independently already-published
   package.

6. **Required host evidence is blocking.** A developer may run a local host
   smoke without an installed host, but release promotion must fail on a
   missing host, unsupported host, failed isolated bootstrap, or failed local
   readonly call. Real SwitchBot accounts are not required or forwarded.

7. **`bundle-smoke` must stay blocking and matrixed.** Because the bundle is
   the publish source, it has to start cleanly on every Node version the
   package currently tests (`engines.node >= 18`). The job runs `npm run build +
   shebang count + node --check + --version + bundle size test` on Node
   18/20/22/24. Adding another supported LTS line means adding it to the
   matrix; making the job advisory again can let users install a broken CLI
   without CI catching it.

## Related tests

- `tests/version.test.ts` — asserts shebang presence and `--version` parity
  with `package.json`.
- `tests/build/` — esbuild bundle guards (shebang count, `node --check`,
  size budget).
- `scripts/smoke-pack-install.mjs` — the end-to-end install smoke used by
  both the `pre-push` hook and the CI / publish workflows.
- `tests/build/release-candidate-promotion.test.ts` — real npm against a local
  registry fixture covering first promotion, equal/newer versions, stale
  multi-package candidates, prerelease rejection, and registry errors.
- `tests/build/release-publication-workflow.test.ts` — local npm and GitHub
  fixtures covering sealed artifacts, partial promotion, readback, and
  same-run recovery with the GitHub Release gate intact.
- `tests/build/keychain-smoke.test.ts` — isolated command fixtures verify smoke
  cleanup, replacement, and rejection of fallback or corrupt reads.
- `scripts/smoke-keychain.mjs` — actual native credential lifecycle in the
  three-OS CI matrix; local fixtures do not prove those OS jobs ran.
