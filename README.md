# @switchbot/openapi-cli

[![npm version](https://img.shields.io/npm/v/@switchbot/openapi-cli.svg)](https://www.npmjs.com/package/@switchbot/openapi-cli)
[![npm downloads](https://img.shields.io/npm/dm/@switchbot/openapi-cli.svg)](https://www.npmjs.com/package/@switchbot/openapi-cli)
[![license](https://img.shields.io/npm/l/@switchbot/openapi-cli.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/@switchbot/openapi-cli.svg)](https://nodejs.org)
[![CI](https://github.com/OpenWonderLabs/switchbot-openapi-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/OpenWonderLabs/switchbot-openapi-cli/actions/workflows/ci.yml)

Discover and control SwitchBot devices, run scenes, and stream events from your terminal.
Connect an AI assistant through the built-in MCP server.

[Commands](#commands) · [Supported devices](#supported-devices) · [Agent setup](#private-agent-sign-in) · [Credentials](#credentials) · [Changelog](./CHANGELOG.md)

## Installation

Use [Node.js 18 or newer](https://nodejs.org/) and a private terminal.

```bash
npm install -g @switchbot/openapi-cli
switchbot auth qr
```

**Scan the QR code with the SwitchBot App** or open the full sign-in link below
the countdown in a browser on the same computer. Check that the service is
**SwitchBot** before approving. Return to the terminal and press Enter to save
your first login to `default`. You don't need to copy API keys.

The service currently reports **120 seconds (2 minutes)** per QR code.
Follow the countdown for your code. If it expires, run `switchbot auth qr`
again to get a new one.

Keep the code and link private. Press Ctrl+C to cancel before saving.
If your installed CLI doesn't list `qr` under `switchbot auth --help`,
upgrade it or use `switchbot auth login` for browser sign-in to a profile.

## Quick start

Check the account by listing its devices and scenes:

```bash
switchbot devices list
switchbot scenes list
```

Use a device ID from the list to check its status and available commands.
Preview a supported action before running it:

```bash
switchbot devices status <id>
switchbot devices describe <id>
switchbot --dry-run devices command <id> turnOn
```

Remove `--dry-run` to send the command. For scripts, use `switchbot devices list --json`
and check the [exit code](#exit-codes). If sign-in fails, run `switchbot doctor --section credentials`.

### Sign-in options

| Situation | What to do |
| --- | --- |
| Can't scan | Open the full link under the QR code (Ctrl+click in some terminals). If the callback port is busy, scanning still works. |
| SSH or no browser | Run `switchbot auth qr --ascii` in a terminal large enough for the code. |
| Prefer a browser | Run `switchbot auth qr --browser`. If it doesn't open, use the private local address printed in the terminal. Confirm on that page. |
| Keep your existing account | At the replacement prompt, type `profile work` and confirm. Use `switchbot --profile work devices list` to check that account. |

On first sign-in, type a profile name to use it instead of `default`. Waiting
10 seconds selects `default` but **doesn't save** until you press Enter.
When replacing an existing account, Enter confirms; a 10-second timeout cancels.

**An explicit destination skips the extra terminal prompt.** `switchbot auth qr --profile work`
or `switchbot auth qr --config ./work.json` replaces credentials there after successful
sign-in. `--config` wins if both are supplied. Keep the same option on subsequent
commands. Private browser pages and agent sessions still require confirmation.

### Private agent sign-in

In a trusted one-to-one chat, ask **“Sign me in to SwitchBot.”** Scan the QR image
or open the official link on the CLI computer. Tell the agent when you're done
and check the destination before approving the save. In shared chats, use a
private terminal instead. Never send tokens, secrets or local page addresses.

With local CLI access, no Skill or MCP plugin is required. For a device task
blocked by missing credentials in a trusted private chat, the CLI directs the
agent to show a QR immediately. Codex gets a text QR or private PNG
without opening a browser. Saving or replacing credentials still requires
separate consent. An ordinary `devices list` never launches a login on its own.

The agent needs private display and local CLI access, or a trusted stdio
server started with `switchbot mcp serve --local-auth --agent-qr`. With only
`--local-auth`, authorization happens on a private page. HTTP and read-only MCP
servers don't expose sign-in tools. See [inline sign-in](./docs/agent-guide.md#inline-sign-in-for-a-private-chat)
and [local MCP login](./docs/agent-guide.md#private-qr-login-over-stdio).

Choose your host: [Codex](#codex-integration) · [Claude Code](#claude-code-integration) · [Gemini CLI](#gemini-cli-integration) · [OpenClaw](#openclaw-integration).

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

- **Plug Mini (IT) and Outdoor Plug (EU):** `power` is watts, not the on/off state. Use `switchStatus` (0 off, 1 on). `usedElectricity` is daily watt-minutes.
- **Hub 4, Vision Doorbell and Outdoor Pan/Tilt Cam 3K:** query status rather than sending commands. Camera image URLs can expire; use `--no-cache` for fresh status.
- **Robot Vacuum Cleaner S30:** `selfClean` accepts 1–4, with 4 emptying the dustbin. Unlike S10/S20, there is no `refill`.
- **AI Art Frame and AI Art Frame 2:** `deleteImage` is permanent. Use a [reviewed plan](./docs/agent-guide.md#reviewing-an-art-frame-deletion) and don't retry an uncertain result.

See the [protocol notes](./docs/openapi-alignment-ambiguities.md) for model-specific fields and documentation limits.

## Codex integration

```bash
npx @switchbot/openapi-cli codex setup
```

This installs or upgrades the CLI and [Codex plugin](./packages/codex-plugin/)
and registers the plugin. Alternatively, use the Codex marketplace:

```bash
codex plugin marketplace add OpenWonderLabs/switchbot-openapi-cli
codex plugin add switchbot@switchbot
```

The root `marketplace.json` is for Codex's Git marketplace (Route B).
Claude Code uses `.claude-plugin/marketplace.json` instead.
Restart Codex and ask it to list your SwitchBot devices.

## Claude Code integration

```bash
npx @switchbot/openapi-cli claude-code setup
```

This registers the MCP server for your user. Restart Claude Code to load the tools.
For the [optional skill](./packages/claude-code-plugin/), use the Claude Code marketplace:

```text
/plugin marketplace add OpenWonderLabs/switchbot-openapi-cli
/plugin install switchbot@switchbot
```

## Gemini CLI integration

```bash
npx @switchbot/openapi-cli gemini setup
switchbot gemini doctor
```

Restart Gemini CLI after registration. For slash commands and `GEMINI.md`
context, install the [full extension](./packages/gemini-extension/) instead.

## OpenClaw integration

Install the [OpenClaw MCP bundle](./packages/openclaw-skill/) from a **local archive**
after [installing the CLI and signing in](#installation):

```bash
npm pack @switchbot/openclaw-skill@0.3.0
openclaw plugins install ./switchbot-openclaw-skill-0.3.0.tgz --force --accept-capabilities
```

`switchbot install --agent openclaw` isn't supported. Installing the bundle
by npm package name uses a different OpenClaw route. See [host compatibility](./docs/host-compatibility.md).

## Credentials

[QR sign-in](#installation) uses the OS keychain when available and a local file
otherwise. For an account protected by the keychain, unlock or restore it:
deleting an entry or losing access does **not** enable an older backup file.

| Source, in priority order | When it's used |
| --- | --- |
| `SWITCHBOT_TOKEN` and `SWITCHBOT_SECRET` | Both are set, typically by a CI secret manager. Unset both before QR login. |
| `--config <path>` | Reads only the selected file, bypassing the keychain. Use a dedicated file, not a project config or cache. |
| OS keychain | The selected profile has a stored entry. |
| Local file | `~/.switchbot/config.json` for `default`, or `~/.switchbot/profiles/<name>.json` for a named profile. |

**Manual setup (optional):** if you already have an [API token and secret](https://github.com/OpenWonderLabs/SwitchBotAPI#getting-started),
run `switchbot config set-token` and enter them at the prompts. This writes
the file, not the keychain. Don't put secrets in command history, chat or logs.

### Switching accounts and caches

After a CLI credential change, running clients discard stale account data on
their next use. Restart MCP, MQTT and live rules to subscribe to the new account.
Check the outcome of in-flight actions before retrying them.

- **Upgrading:** stop older clients first. On Windows `Work` and `work` share a profile. If an old `Default.json` conflicts with `config.json`, select the intended file with `--config` and move the legacy file before using the alias.
- **External edits:** stop affected processes, run `switchbot cache clear` with the same `--profile` or `--config`, then restart. External tools don't notify the CLI.
- **Moving to the keychain:** `switchbot auth keychain migrate` copies the credentials. Add `--delete-file` only for an unshared regular file. If cleanup fails, inspect the source before removing anything.
- **Reset:** preview with `switchbot reset --dry-run`. `--profile` does **not** limit reset to one account. See [reset scope](#other).

### Recovering a failed credential change

Stop affected clients. Use the **original** `--profile` or `--config` throughout.
Don't sign in again just because cache cleanup failed.

| Reported state | Next step |
| --- | --- |
| `saved_unsynced` or `deleted_unsynced` | The write or deletion completed. Run a full `switchbot cache clear`, then restart and verify. |
| `verification_required` | Inspect the account and repair any partial credential pair. Run `switchbot config recover` for a file or `switchbot auth keychain recover` for a native entry. |

For HTTP `401`, check the credential source and system clock. For `429`, honor
`Retry-After`; throttling doesn't necessarily mean the daily quota is exhausted.
See [profiles and credential refresh](./docs/agent-guide.md#profiles-and-credential-refresh)
for cache isolation, recovery checks and migration details.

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
switchbot auth qr [--ascii | --browser]
switchbot auth login                              # QR on a private interactive terminal
switchbot auth login --method browser [--no-open] [--timeout 60]
switchbot auth login --agent --format markdown     # ready-to-copy QR for private text chat
switchbot auth login --agent --json [--output <new-file.png> | --browser] [--timings]
switchbot auth qr --no-wait --json [--output <new-file.png>]
switchbot auth qr --show <sessionId> --ascii        # standard text for the same live chat QR
switchbot auth qr --here [--ascii]
switchbot auth qr --show <sessionId> --browser      # only if auth.redisplayModes includes browser
switchbot auth qr --status [sessionId]
switchbot auth qr --confirm <sessionId>
switchbot auth qr --cancel <sessionId>
switchbot auth keychain describe/set/get/migrate/delete/recover
```

Plain interactive `auth login` now shows a QR and asks before saving. Use
`--method browser` to select browser OAuth. Outside supported agent shells, legacy JSON and
piped login keep the blocking browser flow, as do `--no-open` and explicit
timeout invocations. A timeout after `auth login` uses seconds. A root timeout
before the command uses milliseconds for HTTP requests.

Agent mode does not wait for sign-in. Check `state` and `nextAction` before continuing.
In supported terminal agents (Codex, Claude Code, Gemini CLI, OpenCode, Cursor,
Antigravity), `auth login` and `auth qr` default to a background QR session
without launching a browser or another terminal. In agent shells, `auth qr --ascii`
also requires a separate save confirmation, even with `--profile` or `--config`.
Run `switchbot agent-bootstrap --sections auth --json` to preview the suggested
presentation and command without starting a login. Automatic login and
`--agent --json` use the same selection: remote shells, Windows, WSL, headless
or unknown terminals, and non-Codex terminal agents default to stateless
standard half-block text QR (no background worker process to be terminated by
sandboxes or Windows Job Objects), so every terminal and font can render a
scannable code directly. Locally in Codex, Kitty-compatible graphics or a
desktop display with a non-dumb terminal suggest PNG. Set
`SWITCHBOT_QR_MODE=text` or `SWITCHBOT_QR_MODE=image` to override the local
Codex preference (unset to restore automatic selection).
If a Codex reply only shows a label, **type `!switchbot auth qr --here` in the
private Codex input box**, including the `!`. Codex displays the command
output directly. It reuses the current unscanned CLI code or starts one
if none is pending. Add `--ascii` if compact characters appear as boxes. Use the
same profile or config throughout. After approving in the app, tell the agent;
saving credentials still requires separate consent.
For `switchbot auth login --agent --json`, show `data.qrText` verbatim in a code
block when present. On local desktop/graphics Codex terminals (or with
`SWITCHBOT_QR_MODE=image`), it returns a private 256 × 256 PNG at
`data.file_path`; follow `data.hint` to show the image inline in the private
reply. The file is
removed when scanned, cancelled or expired. If only a label appears or the
image is hard to scan, ask for the same QR as text (`auth qr --show <sessionId> --ascii`).
Remote shells, non-Codex terminal agents, and clients unable to save the PNG get text instead.
Use `--agent --format markdown` to request text from the start.
Standard half-block characters are the default for broad font and TUI
compatibility. To opt into compact Unicode 16 octants on a capable local
Windows Terminal with a Unicode 16 font (such as recent Cascadia Mono), set
`SWITCHBOT_QR_COMPACT=1`.
Only scan on a private screen. Do not start a second login.
`--output` still writes a private PNG. `--agent --json --browser` explicitly
opens a private page and cancels if it isn't requested within five seconds.
If a restricted sandbox or Windows command runner terminates the background
worker before sign-in completes, run `switchbot auth qr` in a private terminal
(or approve unsandboxed execution for the login command).
Only `connected` confirms a saved login. To measure local startup, approvals,
exchange and storage separately, include `--timings` at start and on subsequent
JSON status or confirmation calls.

### `config`

```bash
switchbot config set-token     # interactive manual entry
switchbot config show
switchbot config recover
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

Run `switchbot doctor --list --json` to discover checks without running probes.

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

For isolated local checks, see [credential safety verification](./docs/credential-safety-verification.md).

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
