# @switchbot/openapi-cli

[![npm version](https://img.shields.io/npm/v/@switchbot/openapi-cli.svg)](https://www.npmjs.com/package/@switchbot/openapi-cli)
[![npm downloads](https://img.shields.io/npm/dm/@switchbot/openapi-cli.svg)](https://www.npmjs.com/package/@switchbot/openapi-cli)
[![license](https://img.shields.io/npm/l/@switchbot/openapi-cli.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/@switchbot/openapi-cli.svg)](https://nodejs.org)
[![CI](https://github.com/OpenWonderLabs/switchbot-openapi-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/OpenWonderLabs/switchbot-openapi-cli/actions/workflows/ci.yml)
[![Fully tested: 3300 tests](https://img.shields.io/badge/tests-3300-blue)](#development)

SwitchBot smart home CLI — control devices, run scenes, stream events, and plug AI agents into your home via the built-in MCP server.

- **npm:** [`@switchbot/openapi-cli`](https://www.npmjs.com/package/@switchbot/openapi-cli)
- **Source / issues:** [github.com/OpenWonderLabs/switchbot-openapi-cli](https://github.com/OpenWonderLabs/switchbot-openapi-cli)
- **Releases / changelog:** [GitHub Releases](https://github.com/OpenWonderLabs/switchbot-openapi-cli/releases)

---

**Human** — start with [Quick start](#quick-start): colored tables, error hints, shell completion, `switchbot doctor`.  
**Script** — start with [Global options](#global-options): `--json`, `--format tsv/yaml/id`, `--fields`, stable exit codes, audit log.  
**Agent** — start with [`docs/agent-guide.md`](./docs/agent-guide.md): `mcp serve`, `schema export`, `plan run`, destructive-command guards.

Every surface shares the same catalog, cache, and HMAC client.

---

## Installation

```bash
npm install -g @switchbot/openapi-cli
```

Requires Node.js ≥ 18. Run `switchbot auth qr` to scan with the SwitchBot App or click the SwitchBot sign-in link — no Developer Options needed.

To use API token/secret directly instead, first obtain your credentials from the SwitchBot app:

1. Open **Profile → Preferences → About** (app V9.0 or newer).
2. Tap **App Version** 10 times to expose **Developer Options**.
3. Open **Developer Options → Get Token** and copy the token and secret.
4. For older apps, App Version is directly under Preferences. See the [official credential instructions](https://github.com/OpenWonderLabs/SwitchBotAPI/blob/dc9a6b0e4ad77882c72d186ecd5d134113acdad0/README.md#getting-started).

Then run:

```bash
switchbot config set-token <token> <secret>
```

---

## Supported devices

Run `switchbot catalog show` for the effective catalog, including aliases and per-command details. Discovery follows the pinned official documentation; undocumented defaults and live-device behavior are not certified by local metadata.

| Category | Devices |
| --- | --- |
| **Lighting** | Color Bulb · Strip Light · Strip Light 3 · RGBICWW Strip Light · RGBICWW Light Bars · Floor Lamp · RGBICWW Floor Lamp · Ceiling Light · Ceiling Light Pro · RGBICWW Ceiling Light · RGBIC Neon Rope Light · RGBIC Neon Wire Rope Light · Candle Warmer Lamp · Permanent Outdoor Lights |
| **Climate** | Humidifier · Humidifier2 · Air Purifier VOC · Air Purifier Table VOC · Air Purifier PM2.5 · Air Purifier Table PM2.5 · Smart Radiator Thermostat |
| **Security** | Smart Lock · Smart Lock Pro · Smart Lock Pro Wifi · Smart Lock Ultra · Smart Lock Ultra Max · Lock Lite · Lock Vision · Lock Vision Pro · Keypad · Keypad Touch · Keypad Vision · Keypad Vision Pro · Garage Door Opener · Video Doorbell · Vision Doorbell _(status only)_ |
| **Curtains & blinds** | Curtain · Curtain3 · Curtain 4 · Blind Tilt · Roller Shade |
| **Power** | Plug · Plug Mini (US) · Plug Mini (JP) · Plug Mini (EU) · Plug Mini (IT) · Outdoor Plug (EU) · Relay Switch 1 · Relay Switch 1PM · Relay Switch 2PM |
| **Fans** | Battery Circulator Fan · Battery Circulator Fan 2 Pro · Circulator Fan · Standing Circulator Fan |
| **Cleaning** | Robot Vacuum Cleaner S1 · Robot Vacuum Cleaner S1 Plus · K10+ · K10+ Pro · Robot Vacuum Cleaner K10+ Pro Combo · Robot Vacuum Cleaner S10 · Robot Vacuum Cleaner S20 · Robot Vacuum Cleaner S30 · Robot Vacuum Cleaner K11+ · Robot Vacuum Cleaner K11 Plus Pro · Robot Vacuum Cleaner K20 Plus Pro |
| **Sensors** _(read-only)_ | Meter · MeterPlus · WoIOSensor · MeterPro · MeterPro(CO2) · WeatherStation · Motion Sensor · Presence Sensor · Contact Sensor · Water Detector · Wallet Finder Card |
| **Hubs** _(read-only)_ | Hub · Hub Plus · Hub Mini · Hub 2 · Hub 3 · Hub 4 · AI Hub |
| **Cameras** | Indoor Cam · Pan/Tilt Cam · Pan/Tilt Cam 2K · Pan/Tilt Cam Plus 2K · Pan/Tilt Cam Plus 3K · Outdoor Spotlight Cam · Outdoor Pan/Tilt Cam 3K _(status only)_ · Solar Pan/Tilt Cam 2K |
| **Other** | Bot · AI Art Frame · AI Art Frame 2 (also discoverable as AI Art Frame Luma) · AI MindClip · Kata Friends · Home Climate Panel · Remote |
| **IR virtual remotes** _(via Hub)_ | Air Conditioner · TV · Streamer · Set Top Box · DVD · Speaker · Fan · Light · Others |

### Device contract notes

**OpenAPI changes in CLI 3.11.0:**

- **Plug Mini (IT) and Outdoor Plug (EU):** `switchbot --json devices status <plugId>` reports `power` in watts and `usedElectricity` in watt-minutes for the day. Read `switchStatus` (0 off, 1 on) for the relay state. The two models have distinct webhook identities; their events do not report energy readings.
- **Hub 4 and Vision Doorbell:** use `switchbot --json devices status <id>` rather than sending a command. Hub 4 reports motion and environmental readings and has webhook events. Vision Doorbell reports `version`, `battery`, and `online`; no webhook is documented. Unlike Video Doorbell, it has no motion-detection controls. Its inventory entry may include `lockDeviceId` (a linked lock ID or `null`).
- **Robot Vacuum Cleaner S30:** `switchbot --dry-run devices command <s30Id> selfClean 4` previews emptying the dustbin. S30 takes a number from 1 to 4 and has no `refill`; do not reuse an S10/S20 command list.
- **AI Art Frame and AI Art Frame 2:** `deleteImage` permanently deletes one eligible album image by `random`, `newest`, or `oldest`. Use a [reviewed plan](./docs/agent-guide.md#reviewing-an-art-frame-deletion); do not retry on an uncertain outcome.

See the [pinned protocol notes](./docs/openapi-alignment-ambiguities.md) for model-specific fields and limits of the evidence.

**Available since CLI 3.10.0:**

- Light Bars accept object parameters. For example: `switchbot devices command <lightBarId> setLightEffect '{"effectId":1}'`; `effectId` is an integer from 0 through 25.
- Outdoor Pan/Tilt Cam 3K is status-only. Camera status may include `latestImage` as `{ imageUrl, expireAt }`; `expireAt` is Unix seconds. Treat cached URLs as potentially expired, do not download or persist image bytes, and query again with `--no-cache` when a fresh status is needed.
- Solar Pan/Tilt Cam 2K supports motion-detection enable/disable only. Disabling detection is destructive and follows the reviewed approval path; it is not a substitute for camera streaming or PTZ control.
- Light Bars webhook field shapes are documented, but their exact `context.deviceType` identifier is not discoverable from the official material. The CLI does not guess a mapping.

---

## Quick start

```bash
switchbot auth qr                           # scan or click the sign-in link
switchbot config set-token <token> <secret> # or set credentials manually
switchbot devices list                      # list all devices
switchbot devices command <id> turnOn
switchbot doctor                            # self-check
```

Run `switchbot auth qr` in a private interactive terminal. Scan and confirm
in the SwitchBot App, then press Enter to authorize OpenAPI access. On first
login, you can type a profile name instead. Any non-empty input, including
`YES` or `no`, selects a name and requires a separate confirmation. Only a
bare Enter accepts the default; whitespace and padded names are invalid.
After 10 seconds of inactivity the CLI selects `default` but still waits
for Enter before saving.

To skip the terminal confirmation, specify a destination, for example
`switchbot auth qr --profile default` or `switchbot auth qr --config ./work.json`.
After successful sign-in and verification, the CLI **replaces any credentials
at that destination** without another prompt. If you specify both, `--config`
takes precedence and the profile is not changed. This also applies to `--ascii`.

Without either option, press Enter within 10 seconds to replace existing
credentials. To keep the default account and sign in elsewhere, type
`profile work` instead, then confirm the new destination. Type `n` or `no`,
press Ctrl+C, or let the replacement prompt time out to cancel. The private QR page
always requires confirmation, including for MCP.
It shows the actual destination. For `--config`, only that page shows the
file path; JSON and MCP report `target: "config"` without the path or profile.

If you cannot scan, click the SwitchBot login link below the countdown (Ctrl+click
in some terminals) or copy the entire URL into a browser on the same machine.
Sign in on the official site, then return to the terminal. If
the local callback port is unavailable, QR sign-in still works. Continue
scanning, or cancel with Ctrl+C and use `switchbot auth qr --browser` with
the same destination for a private QR page. `auth login --no-open` still
requires the OAuth callback port. Never share the code or one-time link
or use a recorded terminal.

- `switchbot auth qr --ascii` requires terminal display and never opens a browser.
- `switchbot auth qr --browser` opens a private local page instead. Scan and
  confirm on your phone, or click the SwitchBot sign-in link in the page.
  Return to that page to authorize saving. This is also the default with
  `--json` or non-interactive input or stderr; the QR code stays out of logs.
- If `--browser` cannot open the page or it has not loaded after 5 seconds,
  the CLI prints the same page's private address in an interactive terminal.
  Open it on the same machine. JSON, non-interactive sessions and MCP never
  print the address. For SSH without a browser, use `--ascii` in a large enough terminal.
- `switchbot auth login` remains available for browser OAuth.

The app should identify the service as **SwitchBot**, whether you scan the
code directly or sign in through the official website. If you see another
service name, cancel instead of approving.

Cancel before saving with Ctrl+C. Once the credential store starts writing,
wait for the actual result. A complete `SWITCHBOT_TOKEN` and `SWITCHBOT_SECRET`
pair overrides stored credentials and must be unset before QR login.

For a trusted local MCP host, start `switchbot mcp serve --local-auth` and call
`auth_login` with `{"action":"start"}`. Complete the same private page, then use
`{"action":"status"}` and call `list_devices` once the state is `connected`.
If the state is `changed`, another credential operation replaced or removed
the login. Check the account before continuing. See the
[local MCP login flow](docs/agent-guide.md#private-qr-login-over-stdio).
The QR code and page address are not returned to the conversation. Do not
share the code or use this option in a shared session; it is unavailable on
HTTP and the `readonly` tool profile.

### Private agent sign-in

In a trusted one-to-one chat, say **“Sign me in to SwitchBot.”** The agent
shows a QR code and, when available, a clickable official link in the same
reply. Scan with the SwitchBot App or open the link on the CLI computer.
Tell the agent when you're done. Check the destination before approving a
save or replacement. Private chat history is fine, but anyone who sees an
active code or link could use it. Don't forward either.

The agent needs private image delivery and either local CLI access or an
explicitly enabled `switchbot mcp serve --local-auth --agent-qr` stdio
connection. In a group, public or shared chat, use a private terminal instead.
Never send a token, secret or local page address to an agent.

For CLI access, the agent runs `switchbot auth qr --no-wait --json`.
`--output <new-file.png>` writes the image to a private file instead of returning
image data. The file is removed when the session ends. Check `--status` after
signing in. **Only `--confirm <sessionId>` saves credentials** in this mode,
even with an explicit profile or config. Use `--cancel <sessionId>` to stop.
Use the same machine, profile or config throughout. See the
[agent sign-in steps](docs/agent-guide.md#inline-sign-in-for-a-private-chat).

Interactive `codex setup`, `codex repair`, `claude-code setup` and `gemini setup`
offer QR sign-in when credentials are missing. Non-interactive setup gives
instructions instead of starting a login. If the installed CLI lacks `auth qr`,
use `switchbot auth login` for a profile. Upgrade first for an explicit
`--config` destination or if the installed CLI cannot confirm support.

For agents, start with `switchbot agent-bootstrap --compact`. An empty cache
means the inventory is unknown; use `devices list` before choosing a target.
Use `schema export --type S30` for a single model rather than loading the
whole catalog. The [agent guide](docs/agent-guide.md#run-semantics) explains
what approval binds and when an interrupted action must not be retried.

---

## Codex integration

The existing [`@switchbot/codex-plugin`](https://www.npmjs.com/package/@switchbot/codex-plugin)
provides Skill + MCP integration. Plugin 0.2.0 requires CLI ≥3.9.0.
The setup commands below install this MCP-backed plugin.

**Recommended — paste into Codex chat:**

```text
Please set up the SwitchBot integration for me by running:
npx @switchbot/openapi-cli codex setup
Then restart Codex and confirm it's working.
```

`codex setup` installs or upgrades the CLI and plugin packages and registers the plugin with Codex. If sign-in is needed, use [private agent sign-in](#private-agent-sign-in) or scan in a terminal.

**Or install directly:**

```bash
npm install -g @switchbot/openapi-cli @switchbot/codex-plugin
switchbot codex setup           # one-shot bootstrap: register, auth, verify
```

**Or install via Codex Plugin Marketplace** (requires Codex CLI with marketplace support):

```bash
codex plugin marketplace add OpenWonderLabs/switchbot-openapi-cli
codex plugin add switchbot@switchbot
switchbot auth qr
```

---

## Claude Code integration

**Already configured? Paste into Claude Code chat:**

```text
Is my SwitchBot integration working? Please check and list my devices.
```

Claude will call `account_overview` or `switchbot doctor` to verify — no terminal needed.

**Fresh setup — paste into Claude Code chat:**

```text
Please set up my SwitchBot integration by running:
npx @switchbot/openapi-cli claude-code setup
```

Claude will run the setup command via the Bash tool. It installs the CLI if missing and registers the MCP server via `claude mcp add --scope user`. If needed, complete [private agent sign-in](#private-agent-sign-in) or scan in a terminal. Restart Claude Code afterwards to load the MCP tools.

**Or run manually in your terminal:**

```bash
npm install -g @switchbot/openapi-cli
switchbot claude-code setup
```

The optional skill package [`@switchbot/claude-code-plugin`](https://www.npmjs.com/package/@switchbot/claude-code-plugin) bundles the SKILL.md context document. Install it only if your environment does not already load the skill automatically.

**Or install via Claude Code Plugin Marketplace** (requires Claude Code with plugin marketplace support enabled):

```text
/plugin marketplace add OpenWonderLabs/switchbot-openapi-cli
/plugin install switchbot@switchbot
```

**Note:** The root `marketplace.json` in this repo is for Codex CLI Route B (git sparse clone) and points to `packages/codex-plugin/plugins/switchbot`. The `.claude-plugin/marketplace.json` is for Claude Code Plugin Marketplace and points to `packages/claude-code-plugin/plugins/switchbot`.

---

## Gemini CLI integration

The Gemini extension is in [`packages/gemini-extension/`](./packages/gemini-extension/) — it provides 29 MCP tools (15 readonly, 18 default, 29 with `--tools all`; including 3 deprecated aliases), a GEMINI.md context file, and 23 slash commands. Plugin/extension 0.2.0 requires CLI ≥3.9.0.

**Recommended — paste into Gemini CLI chat:**

```text
Please set up the SwitchBot integration for me by running:
npx @switchbot/openapi-cli gemini setup
Then restart Gemini CLI and confirm it's working by listing my devices.
```

`gemini setup` installs or upgrades the CLI and registers the MCP server in `~/.gemini/settings.json`. Use [private agent sign-in](#private-agent-sign-in) or scan in a terminal if needed.

**Or install the full extension (adds 23 slash commands + GEMINI.md context):**

```bash
npm install -g @switchbot/openapi-cli
git clone https://github.com/OpenWonderLabs/switchbot-openapi-cli.git
gemini extensions link ./switchbot-openapi-cli/packages/gemini-extension
```

Authenticate with `switchbot auth qr`, or set both `SWITCHBOT_TOKEN` and `SWITCHBOT_SECRET` in the host environment. Empty extension environment placeholders do not authenticate you; the CLI can still use its OS-keychain/file fallback.

**Or run MCP-only setup directly in your terminal:**

```bash
npm install -g @switchbot/openapi-cli
switchbot gemini setup
```

**Verify:**

```bash
switchbot gemini doctor
```

After setup, restart Gemini CLI and ask: "List my SwitchBot devices."

---

## OpenClaw integration

The OpenClaw integration is distributed as [`@switchbot/openclaw-skill`](https://www.npmjs.com/package/@switchbot/openclaw-skill), an MCP bootstrap bundle rather than a native extension or conversational Skill.

**Paste into OpenClaw chat:**

```text
Install the SwitchBot CLI, pack @switchbot/openclaw-skill, and install the
resulting local .tgz bundle with OpenClaw. Guide me through private QR sign-in.
Do not use switchbot install --agent openclaw; that target is not supported.
```

**Or install directly:**

```bash
npm install -g @switchbot/openapi-cli@^3.9.0
npm pack @switchbot/openclaw-skill@0.2.0
openclaw plugins install ./switchbot-openclaw-skill-0.2.0.tgz --force --accept-capabilities
switchbot auth qr
```

`switchbot-openclaw setup` verifies CLI ≥3.9.0 and credential readiness. Its stdio bootstrap writes only JSON-RPC on stdout; setup diagnostics go to stderr. OpenClaw bundle loading, MCP startup and native daemon helpers are separate capabilities—see the package README for the supported route.

Use an explicit Claude-bundle marker and a local directory or archive route.
`openclaw plugins install @switchbot/openclaw-skill` takes the native npm-package
path and is not the bundle route. See [host verification boundaries](./docs/host-compatibility.md).

---

## Credentials

> **Recommended:** use `switchbot auth qr` to scan or click the official login link. Credentials are stored in the OS keychain when available, otherwise in the local config file.

Priority: complete env vars → OS keychain → `~/.switchbot/config.json`.
`--config <path>` bypasses the keychain but not complete environment credentials.
`config set-token` writes the file; an existing keychain entry still takes
precedence. A protected profile remains locked if the keychain is unavailable,
even after a file update. Use `--config` to select the file explicitly.

```bash
switchbot auth qr                              # scan or click the official login link
switchbot auth login                           # browser OAuth only
switchbot config set-token <token> <secret>     # manual setup (alternative)
export SWITCHBOT_TOKEN=... SWITCHBOT_SECRET=... # CI / env override
switchbot auth keychain set/get/delete          # OS keychain management
```

### Switching accounts and caches

Successful `auth login`, `auth qr`, local MCP login, `auth keychain set/delete/migrate`,
`config set-token`, install writes/rollbacks, and credential removal by `reset` or `uninstall --remove-creds`
invalidate the affected credential scope's device list,
status, primed credentials, and idempotency results. Other running CLI/MCP
processes observe the change at their next cache or request boundary. A request
already in flight is not automatically retried under the new account; if it
was already sent, check its outcome before retrying.

Implicit default and `--profile default` share `~/.switchbot/devices.json`
and `status.json`. Named profiles use separate full-SHA-256 cache directories.
On Windows, names that differ only by case (including `Default` and `default`)
refer to the same credential profile. Stop old processes before upgrading and
use the original spelling to retain existing keychain protection.
Older short-hash inventory/status caches are ignored; refresh them with
`switchbot --profile <name> devices list`. Profile credentials are unchanged.
`--config` uses a separate `.switchbot-cache` subdirectory per file, even
for files in the same directory. Old sibling caches are ignored and left
untouched. Choose a credentials filename such as `work.json`, not a reserved
name such as `devices.json` or `status.json`.

**Upgrading an existing installation:** stop older MCP servers, daemons and
other long-running CLI processes before changing accounts. Upgrade all copies
and restart them with the same options. Older versions watch the directory
containing `--config`, not the new per-file cache, and can keep serving the
previous account after a new CLI signs in.

Concurrent credential updates to the same file are rejected, including when
one command uses `--profile` and another selects its file with `--config`.
These selectors keep separate device caches because only the profile can
read the native keychain. Existing file settings are preserved when changing
credentials. QR login, browser login and install snapshot the actual destination
before waiting, then strictly reread each field under the write lock. A missing
field differs from a read error; external edits or changed revisions require a
new explicit operation. Install rollback only restores the version it still owns.
Back up and repair invalid JSON before trying to save again.

`saved_unsynced` or `deleted_unsynced` means the save or deletion completed but
refresh failed. Stop affected processes and run a full `switchbot cache clear`
with the original `--config` or `--profile`. Do not switch between them even if
they refer to the same file. Clearing only `--list` or `--status` cannot complete
a refresh. Restart and verify the account. Do not repeat the login blindly.

`verification_required` means a write or deletion was interrupted. Keep affected
processes stopped and check the original destination. Repair any partial pair
before running the matching command:

```bash
switchbot --config ./work.json config recover      # explicitly selected file
switchbot --profile work config recover            # profile's credential file
switchbot --profile work auth keychain recover     # native keychain
```

Recovery verifies a complete pair against OpenAPI (or confirms both fields
absent), rereads it under the same lock, and clears both caches before resuming.
A partial pair, unreadable store, wrong backend or changed scope remains blocked.
Ordinary `cache clear` cannot publish an unverified change. Older pending records
without ownership information require manual inspection.

`auth keychain migrate --delete-file` requires a regular, unshared profile source.
Symlinks and shared targets are refused before native writes. Copy-only migration
keeps the requested source path in JSON and invalidates only the changed native
scope. Cleanup rechecks file identity and content; a replaced or unreadable source
is kept and reported as a partial migration with exit 1.

Direct edits to credential files, environment variables, or an external
keychain tool do not publish this invalidation. Stop affected long-running
processes, run `switchbot [--profile <name> | --config <path>] cache clear`,
then restart them with the intended credentials. MCP, `events mqtt-tail` and
live rules stop processing old MQTT events when the startup account changes,
even within one profile. Restart the affected command or server to subscribe
with the new account. Audit, policy, and event-history files are not cleared.
[Details and safety boundaries](./docs/agent-guide.md#profiles-and-credential-refresh).

If a profile requires a native keychain, restore or unlock it before signing
in. Login will not silently switch to a file. Removing a native entry with
`uninstall --remove-creds` or `auth keychain delete` leaves any backup file
intact but prevents automatic fallback. Use `--config` only if you intend to
select that file's account. Offline CLI commands,
MCP catalog/history/policy tools, and credential repair remain available.
MCP policy validation requires credentials only with `live: true`.
HTTP MCP also honors `--config` when a request selects a named profile; the
override selects the account, while profile-name and bearer-token checks
remain enforced.

For HTTP `401`, check the active token/secret, signature and system clock;
use `auth login` or replace the credential source locally, never paste secrets
into chat. For `429`, honor `Retry-After` and reduce request frequency.
Throttling is not necessarily daily-quota exhaustion; local quota counters
are not the server's authoritative remaining allowance.

---

## Commands

### `devices`

```bash
switchbot devices list [--wide] [--filter 'type=Bot'] [--json]
switchbot devices status <id> [--ids A,B,C]
switchbot devices diary <id> --start <unix-ms> --end <unix-ms>  # Kata diary window ≤31 days
switchbot devices command <id> <cmd> [parameter]
switchbot devices expand <id> setAll --temp 26 --mode cool  # named flags for packed params
switchbot devices watch <id> [--interval 10s] [--for 5m]
switchbot devices batch turnOff --filter 'type=Bot'
switchbot devices meta set <id> --alias "Office Light"
```

### `scenes`

```bash
switchbot scenes list
switchbot scenes execute <sceneId>
```

### `mindclip`

```bash
switchbot mindclip recordings --device <id> --page <n> --size <n>
switchbot mindclip recording <id> [--language en|zh]
switchbot mindclip summary <id>
switchbot mindclip transcript <id>
switchbot mindclip todos --completed 0|1|2 --page <n> --size <n> [--category 0..5]
switchbot mindclip daily --date YYYY-MM-DD
switchbot mindclip weekly --week YYYY-Www
switchbot mindclip urgent-todos --date YYYY-MM-DD
```

The CLI and MCP require the official device/pagination/date/week query fields.
They do not infer server defaults. Legacy extra filters and numeric filter meanings
remain [unverified](docs/openapi-alignment-ambiguities.md).

### `codex`

```bash
switchbot codex setup [--yes] [--dry-run] [--json]   # full bootstrap
switchbot codex doctor [--quiet] [--json]             # 7-check health summary
switchbot codex repair [--skip re-auth] [--yes]       # re-register + re-verify
```

### `gemini`

```bash
switchbot gemini setup [--yes] [--dry-run] [--json]   # register MCP in ~/.gemini/settings.json
switchbot gemini doctor [--quiet] [--json]             # check CLI + MCP + credentials health
```

### `auth`

```bash
switchbot auth login [--no-open] [--timeout 60]
switchbot auth qr [--ascii | --browser]
switchbot auth qr --no-wait --json [--output <new-file.png>]
switchbot auth qr --status [sessionId]
switchbot auth qr --confirm <sessionId>
switchbot auth qr --cancel <sessionId>
switchbot auth keychain describe/set/get/migrate/delete/recover
```

### `config`

```bash
switchbot config set-token <token> <secret>
switchbot config show
switchbot config list-profiles
```

### `mcp`

```bash
switchbot mcp serve    # stdio — default 18 tools; readonly 15; --tools all 29
```

Read endpoints added in CLI 3.9.0: `mindclip transcript <id>` and `devices diary <id> --start <unix-ms> --end <unix-ms>`. Both are available in the readonly MCP profile; diary windows are limited to 31 days and embedded detail strings remain raw.

### `webhook`

```bash
switchbot webhook setup <url>
switchbot webhook query [--details <url>]
switchbot webhook update <url> --enable/--disable
switchbot webhook delete <url>
```

### `events`

```bash
switchbot events tail [--filter deviceId=X] [--port 8080]
switchbot events mqtt-tail [--max 10] [--for 30s] [--json]
```

### `status-sync`

```bash
switchbot status-sync start --openclaw-model home-agent
switchbot status-sync status --json
switchbot status-sync stop
```

### `rules` / `daemon`

Policy-driven automations. Triggers: `mqtt` · `cron` · `webhook`. Conditions: `time_between` · `device_state` · `event_count` · `llm`. Actions: `command` · `notify`.

```bash
switchbot rules lint
switchbot rules list/explain/run/simulate
switchbot rules tail/replay/summary/conflicts/doctor
switchbot rules suggest --intent "turn off AC at 11pm" [--llm auto]
switchbot daemon start/stop/reload/status
```

Existing rules may use either `setColor 255 0 0` or `setColor 255:0:0`;
both send `255:0:0`. The same applies to `setColorLightRGB`. JSON object
parameters and audit records retain their existing formats.

### `plan`

Declarative batch operations. A plan file has `version`, `description`, and a `steps` array.

```bash
switchbot plan schema/suggest/validate
switchbot plan run plan.json [--dry-run] [--require-approval]
switchbot plan save/review/approve/execute
```

### `policy`

```bash
switchbot policy new/validate/migrate/backup/restore
```

### `doctor` / `health`

```bash
switchbot doctor [--json] [--fix --yes]
switchbot health check [--json] [--prometheus]
switchbot health serve [--port 3100]
```

The 22 doctor checks are `node`, `path`, `credentials`, `keychain`, `profiles`,
`catalog`, `catalog-coverage`, `catalog-schema`, `inventory`, `cache`, `quota`,
`clock`, `mqtt`, `mcp`, `release-notes`, `policy`, `audit`, `daemon`, `health`,
`notify-connectivity`, `local-llm-reachable` and `daemon-ipc`.
Use `doctor --list --json` to discover them without running probes.

### Other

```bash
switchbot history show [--limit 20]
switchbot quota status/reset
switchbot upgrade-check [--json]
switchbot catalog show/search
switchbot schema export [--type 'Strip Light']
switchbot capabilities --json
switchbot cache show/clear
switchbot reset [--yes] [--keep-credentials]
switchbot completion bash/zsh/fish/powershell
```

**Preview with `switchbot reset --dry-run` before using `--yes`.** Without
`--config`, reset deletes native entries for the selected profile and profiles
found on disk, and removes the default config file. The default native entry and
its guard remain when only that default file is removed. `--profile` does not limit reset to a single account.
Use `--keep-credentials` to preserve credentials. With `--config`, reset
targets the selected file and its local data, not the OS keychain.

---

## Global options

| Flag | Description |
| --- | --- |
| `--json` | Raw JSON output |
| `--format <fmt>` | `table` (default), `json`, `jsonl`, `tsv`, `yaml`, `id`, or `markdown` |
| `--fields <cols>` | Comma-separated column filter |
| `--dry-run` | Preview supported actions without applying changes; unsupported writes fail. Reads may consume quota. Use `rules simulate` for offline rule decisions. |
| `--verbose` | Log HTTP request/response to stderr |
| `--timeout <ms>` | HTTP timeout (default `30000`) |
| `--config <path>` | Override credential file location |
| `--profile <name>` | Named credential profile |
| `--cache <dur>` | Cache TTL (`5m`, `1h`, `off`, `auto`) |
| `--no-cache` | Disable all cache reads |
| `--retry-on-429 <n>` | Max retries for a read or verified repeat-safe write (default `3`); never automatically repeat scenes, custom IR buttons or image deletion |
| `--audit-log` | Append mutating commands to audit log |
| `--audit-log-path <path>` | Custom audit path; use together with `--audit-log` |

---

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Runtime error (API / network / credentials) |
| `2` | Usage error (bad flag / unknown command / validation) |

Policy commands retain their documented specialized exit codes (including YAML parse, existing-file and unsupported-version errors). See `switchbot policy --help`. JSON output uses `{schemaVersion: "1.2", data|error}`; `completion` emits shell source and rejects JSON mode.

---

## Environment variables

| Variable | Description |
| --- | --- |
| `SWITCHBOT_TOKEN` | API token (overrides config file) |
| `SWITCHBOT_SECRET` | API secret (overrides config file) |
| `SWITCHBOT_POLICY_PATH` | Override the shared policy path (default `~/.config/openclaw/switchbot/policy.yaml`) |
| `NO_COLOR` | Disable ANSI colors |
| `CODEX_GIT_MARKETPLACE_REF` | Git ref used when registering the Codex plugin via the git marketplace (default: `main`) |

---

## Development

Verified CLI regression suite: 3300 tests. Plugin workspace checks are separate.

```bash
npm install && npm run build
npm run dev -- <args>   # run from TypeScript via tsx
npm test                # Vitest suite
npm run test:account-lifecycle # focused account/cache/MCP regressions
npm run test:coverage     # suite plus coverage thresholds
node scripts/household-eval.mjs > household-report.json  # offline decision/authority gate, not a model score
```

CI runs CLI regressions on Node 18/20/22/24, enforces coverage on Node 24,
and checks all Markdown and workflow schemas. Native credential checks and
candidate publication/promotion gates are described in the
[release pipeline](docs/release-pipeline.md).

## License

[MIT](./LICENSE) © chenliuyun

---

- [SwitchBot API v1.1](https://github.com/OpenWonderLabs/SwitchBotAPI) · Base URL: `https://api.switch-bot.com` · Rate limit: 10,000 req/day
