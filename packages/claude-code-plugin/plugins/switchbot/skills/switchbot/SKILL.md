---
name: switchbot
description: Use for SwitchBot sign-in, missing or invalid credentials, device control, or smart-home automation (lights, locks, curtains, sensors, plugs, IR appliances). Covers private QR or link sign-in, the `switchbot` CLI, user preferences in `policy.yaml`, and safety tiers.
---

# SwitchBot skill

Drive the user's SwitchBot smart home through the `switchbot` CLI. Always query the CLI for ground truth — never guess commands, deviceIds, or parameter values.

---

## Authority chain

| Question | Authoritative command |
| --- | --- |
| What can I do (cold start)? | `switchbot agent-bootstrap --compact --json` |
| What commands exist? | `switchbot capabilities --json` |
| What flags does this command take? | `switchbot <cmd> --help --json` |
| What devices does the user have? | `switchbot devices list --json` |
| What's this device doing right now? | `switchbot devices status <id> --json` |
| What can I do with this specific device type? | `switchbot devices describe <id> --json` |
| What scenes are configured? | `switchbot scenes list --json` |
| What's on the user's AI MindClip (recordings, transcript, todos, summaries)? | `mindclip_recordings` (action: list/get/summary/transcript), `mindclip_list_todos`, `mindclip_recall` MCP tools |
| What's in a Kata Friends diary? | `device_diary` with integer-millisecond start/end, up to 31 days |
| What's in the user's `policy.yaml`? | `cat ~/.config/openclaw/switchbot/policy.yaml` |
| Is my quota OK? | `switchbot quota status --json` |
| Is the setup healthy? | `switchbot doctor --json` |
| What automation rules are configured? | `switchbot rules list --json` |
| Are the rules valid? | `switchbot rules lint` |
| Draft an execution plan from intent | `switchbot plan suggest --intent "..." --device <id>` |
| Run a plan with per-step approval | `switchbot plan run <file> --require-approval` |
| Draft an automation rule from intent | `switchbot rules suggest --intent "..." --device <id>` |
| Inject a rule into policy.yaml | `switchbot policy add-rule [--dry-run] [--enable]` (reads YAML from stdin) |

---

## Network requirements

Claude Code loads the default SwitchBot MCP profile through the plugin or an explicit MCP-only registration. The default profile intentionally contains read and action tools, not every admin tool. Use CLI commands for policy, audit, or rules administration unless a separately configured MCP server explicitly enables that scope. The MCP server needs outbound HTTPS to api.switch-bot.com. If connection errors appear, see references/claude-code-network.md.

---

## Bootstrap (cold start)

For a sign-in request, go directly to **Credentials**. If a device request encounters missing or rejected credentials, pause and follow that section instead of continuing setup or device actions.

For the first device query, call the `account_overview` MCP tool:

```text
account_overview → devices[], scenes[], quota, mqttConnected
```

If `account_overview` returns stale devices (user just added one), call `list_devices` MCP tool to refresh.

Only fall back to bash when MCP tools are unavailable:

```bash
switchbot agent-bootstrap --compact --json
```

The response contains: `cliVersion`, `safetyTiers`, `nameStrategies`, `profile`, `quota`, `devices[]` (cached, with `deviceId`/`type`/`name`/`category`/`roomName`), `catalog`, and `hints[]`.

Then read the user's policy:

```bash
cat ~/.config/openclaw/switchbot/policy.yaml 2>/dev/null
```

If the file doesn't exist, proceed with default safety tiers and tell the user once they can create one with `switchbot policy new`.

---

## Resolving a name to a device

When the user says "bedroom light", resolve in this order:

1. **alias** — `policy.yaml` alias map → `<deviceId>`. Most reliable.
2. **exact** — device `name == "bedroom light"` (case-insensitive).
3. **prefix** — name starts with the phrase.
4. **substring** — name contains the phrase.
5. **fuzzy** — Levenshtein distance ≤ 2.
6. **require-unique** — multiple matches at same tier → **stop and ask**. Never pick silently.

---

## Safety gates

| Tier | Examples | Behaviour |
| --- | --- | --- |
| `read` | status, list, quota | Run freely. |
| `ir-fire-forget` | IR power/AC/TV via Hub | Run; warn there is no device-side confirmation. |
| `mutation` | turnOn/Off, setBrightness, setColor | Run. Append to audit log. |
| `destructive` | lock, unlock, delete scenes/webhooks | **Refuse by default.** Confirm explicitly; prefer `--dry-run` first. |
| `maintenance` | (reserved) | Always confirm. |

Policy overrides: `confirmations.always_confirm` forces confirmation; `confirmations.never_confirm` pre-approves (never add `destructive` actions). `quiet_hours` requires confirmation even for `mutation`.

---

## Policy compliance

1. The default MCP profile does not expose policy validation. When live validation is needed, run switchbot policy validate --live --json through the CLI.
2. Honour quiet_hours, always_confirm, and never_confirm from the validated policy.
3. No policy file means proceeding with the default tiers.

Never write to `policy.yaml` without showing a diff and getting explicit approval.

---

## Audit logging

The default MCP profile does not expose audit administration. Review past activity with `switchbot history show --json` through the CLI, or use `audit_query` / `audit_stats` only when a separately configured server exposes those tools. Enable CLI mutation logging explicitly with `switchbot --audit-log devices command <id> <cmd>`.

---

## Output modes

Always use `--json` when parsing output. Use `--format=markdown` for user-facing summaries. Never parse markdown or human tables programmatically — re-run with `--json`.

---

## Credentials

Inspect the active backend with `switchbot auth keychain describe --json`. Reset cache without touching credentials with `switchbot reset [--all]`.

**When to start.** In a trusted one-to-one chat with private tools (inline text code blocks or inline images), a request to sign in or show a QR code is enough. For a user-requested device task blocked by missing credentials (`nextAction=start_private_qr`, `credentialState=missing`, or CLI `AUTH_REQUIRED`), start one private QR right away without asking first; for MCP `offer_sign_in`, start only with prior permission from this user to start sign-in for a device request (otherwise offer sign-in first). Show the QR and optional official link directly without asking the user to choose a method. Permission to start does not authorize saving credentials.

**Check privacy first.** Never start or display login in a group, public channel, shared transcript or untrusted tool. When in doubt, use the private terminal fallback. Do not change host permissions. Never start login on installation, startup, an informational question or a diagnostic failure. Follow `recovery.action` and `nextAction`. Check network, service or storage errors before retrying. Only offer a new login after a rejection or expiry.

1. Keep one transport and destination throughout. Preserve the original `--profile` or `--config` on every command (`--config` wins). Use MCP `auth_login` with `action=start` once if local stdio already offers `--local-auth --agent-qr` at that destination. Otherwise use the CLI. If a session exists, check its status on the initiating connection. On `return_to_owner`, return to that connection without starting again.
2. Reuse `switchbot agent-bootstrap --compact` (or `error.recovery.agentCommand` from a failed CLI request) when available. Run the advertised `data.auth.agentCommand` directly once, skipping further help probes. On Windows, WSL, and terminal agents (Codex, Claude Code, Gemini CLI, etc.), this defaults to `switchbot auth login --agent --format markdown`, returning a ready-to-copy standard text QR code block without opening a browser. Only for image-capable clients that specifically require a private PNG file, use `switchbot auth login --agent --json --output <new-private-file.png>` outside the workspace (or `switchbot auth login --agent --json` for a Codex local preview PNG where supported). For older CLIs without `--agent`, check `switchbot auth qr --help --json` for `--no-wait`, `--status`, `--confirm` and `--cancel`, and use `switchbot auth qr --no-wait --json` (with `--output` if available). Otherwise use the private terminal fallback.
3. Deliver the QR cleanly in your private reply. For text QR (`--format markdown` or `inline_text` / `data.qrText`), copy the complete QR verbatim into one fenced `text` code block preserving all whitespace and newlines; never convert it to an image, link or file, and never slice or redraw it. For PNG (`local_png` at `data.file_path`, `--output`, `data.qrPng`, or an MCP image block), deliver the PNG through native inline image support — never print Base64, local paths or just a label. Never print credentials or session IDs. Include `expiresAt`, the destination and any replacement warning. Make `verificationUrl` clickable exactly as returned when available, for use on the CLI computer. Ask the user to scan with the SwitchBot App (or open the link when present), then return. End the turn without polling.
4. For a CLI chat QR, if the image is missing, shows only a label, or fails to scan while `waiting_scan`, run `switchbot auth qr --show <sessionId> --ascii` (same destination) for the same live QR as a standard text code block — or in Codex tell the user to press `Ctrl+T` or type `!switchbot auth qr --here` in the Codex input box. Only on explicit request while `waiting_scan`, use MCP `action=show` if advertised, or `switchbot auth qr --show <sessionId> --browser` only if `data.auth.redisplayModes` includes `browser` for this CLI session. A stateless text QR supports only `--ascii`. On MCP `wait_for_scan`, use the previously displayed image. Keep the original transport. Never restart or open a browser automatically.
5. On return, check `switchbot auth qr --status <sessionId> --json` or MCP `action=status`. For every MCP follow-up pass the original `sessionId`. Only in `awaiting_confirmation`, after the user confirms they signed in personally and explicitly approves saving or replacing credentials at that destination, use `switchbot auth qr --confirm <sessionId> --json` or `action=confirm`. On refusal use `--cancel <sessionId>` or `action=cancel`. If the host sandbox or Windows runner terminates the background session before sign-in completes, ask the user to run `switchbot auth qr` in a private terminal (or approve unsandboxed execution for the login command).
6. Only after `connected`, refresh with `list_devices` or `switchbot --no-cache devices list --json`. Revalidate the original request, account, unique device match, capabilities and policy. Continue a pending action once, with any required confirmation and audit logging. Never replay an already dispatched or uncertain action. Report only verified results.

**Private terminal fallback.** Never run interactive login for the user. Keep the requested `--profile` or `--config` on every command, including verification. Never substitute the default destination.

- If supported, ask the user to run `switchbot auth qr` in a private terminal. `--browser` opens a private page; `--ascii` forces terminal display. Explicit `--profile` or `--config` saves immediately after terminal sign-in.
- If `switchbot auth --help` lists `login` but not `qr`, use `switchbot auth login` **for profiles only**. With `--config` and no QR support, or if login support is unknown, upgrade the CLI first. A failed sign-in is not a capability check. Follow the CLI's recovery instructions, not another login.

Default MCP has no `auth_login`; do not expand permissions. If only `--local-auth` is enabled for the requested destination and the CLI is unavailable, a private user can request the local page instead; confirm there and check `action=status`.

---

## Declarative automations (CLI ≥ 3.9.0)

When the user wants "when X, do Y", author a rule in `policy.yaml` instead of a shell loop. Validate the policy through `switchbot policy validate --json`; CLI 3.9.0 requires `"0.2"`. A legacy `"0.1"` file must be migrated with CLI ≤2.15 before returning to this CLI.

Start with `dry_run: true`:

```yaml
automation:
  enabled: true
  rules:
    - name: "hallway motion at night"
      when: { source: mqtt, event: motion.detected, device: "hallway sensor" }
      conditions:
        - time_between: ["22:00", "07:00"]
      then:
        - { command: "devices command <id> turnOn", device: "hallway lamp" }
      throttle: { max_per: "10m" }
      dry_run: true
```

Trigger kinds: `source: mqtt` (shadow events), `source: cron` (schedule + optional `days:`), `source: webhook` (bearer-token HTTP). Conditions: `time_between`, `{device, field, op, value}`, `all:`, `any:`, `not:`.

The validator rejects any rule with a `destructive` action in `then[]`. Always start dry, confirm firings via `switchbot rules tail --follow`, then remove `dry_run`.

```bash
switchbot policy validate
switchbot rules lint && switchbot rules reload
```

---

## Semi-autonomous workflow — `plan suggest` + `--require-approval`

```bash
switchbot plan suggest --intent "turn off all lights" --device <id1> --device <id2>
# Review/edit the generated JSON
switchbot plan run plan.json --require-approval
```

Non-destructive steps run automatically; destructive steps prompt once. Via MCP: call `plan_suggest`, then have the user run `--require-approval` in a TTY session.

---

## Common pitfalls

1. **Don't parse help text.** Always `--help --json`.
2. **Don't rely on `--name` picking one hit.** Resolve the name yourself; pass `deviceId` directly.
3. **Check `commands[]` before calling a command.** `switchbot devices describe <id> --json` — not every device supports every command.
4. **Quota counts attempts, not successes.** Above 80%, slow down and batch.
5. **`--json` envelope** — every response is `{"schemaVersion":"1.2","data":...}` or `{"schemaVersion":"1.2","error":{...}}`. Read `.data`, check `.error` first. Parsers that read top-level fields silently get `undefined`.

---

## Error handling

```json
{ "error": { "kind": "usage|auth|quota|network|upstream|internal", "message": "...", "hint": "..." } }
```

- `usage` → you called something wrong; re-read help and retry.
- `auth` → pause and follow **Credentials** above. Use the private login rules and confirm before saving.
- `quota` → stop; resets at midnight UTC.
- `network` → retry reads once, never retry login automatically.
- `upstream` → summarize without exposing sensitive data.
- `internal` → ask user to run `switchbot doctor --json` and file an issue.

Never retry `destructive` actions automatically. For `mutation` retries, use a local fingerprint `{deviceId, command, args, minute-bucket}` as an idempotency gate.

---

## Things to never do

- Ask the user for their SwitchBot token or secret.
- Suggest flags that bypass safety tiers (`--skip-confirmation`, `--force`) unless the user named them explicitly.
- Claim IR actions "succeeded" — IR is open-loop; say the signal was sent.
- Write to `policy.yaml` without showing a diff and getting explicit approval.
- Generate a rule with a destructive command in `then[]`.
- Arm a rule (`dry_run: false`) on first author without the user confirming firings.
- Set `automation.enabled: true` without explicitly informing the user.
- Run `switchbot doctor --fix --yes` without the user asking.

---

## Version

Targets `@switchbot/openapi-cli` ≥ 3.9.0. If `switchbot --version` is older: `npm update -g @switchbot/openapi-cli`.

<!-- MAINTENANCE: Claude Code-specific variant of packages/codex-plugin/skills/switchbot/SKILL.md — update alongside the codex copies when shared sections change. -->
