# SwitchBot Codex Plugin

Codex plugin for SwitchBot smart-home control through the authoritative
`switchbot` CLI MCP server.

## What it installs

- A Codex skill at `skills/switchbot/SKILL.md`
- An MCP server definition that runs `switchbot mcp serve` (minimal read/action profile; use `--tools all` only for workflows needing policy/audit/rules administration)
- Legacy helper binaries: `switchbot-codex-auth` and `switchbot-codex-install`

## Requirements

- Node.js `>=18`
- `@switchbot/openapi-cli >=3.9.0`
- Codex with plugin marketplace support

## Install

### Recommended

```bash
npx @switchbot/openapi-cli codex setup
```

`switchbot codex setup` installs or upgrades the CLI and Codex plugin packages
if needed, registers the plugin with Codex, prompts for credentials when
needed, then verifies the integration.

### Direct Codex install

Codex does not expose an install-time command hook. After installing the plugin
directly from Codex, finish the CLI and credential setup with:

```bash
npx @switchbot/openapi-cli codex setup
```

## Verify

Run:

```bash
switchbot --version
switchbot doctor
switchbot devices list
```

Then restart Codex and ask:

> List my SwitchBot devices and tell me which ones are currently on.

## Sign in or reconnect

In a trusted private chat, say **“Sign me in to SwitchBot.”** With CLI access and inline images, the agent shows a QR code and, when available, a clickable official link right away. Private chat history is fine; don't forward the message. Scan with the SwitchBot App or open the link on the CLI computer. Tell the agent when you're done. Check the destination before approving a save or replacement.

You can give the agent prior permission in this private chat to start sign-in when a device request needs credentials. The agent can show the QR immediately and continue the pending request after approval and safety checks. If the image did not appear, ask to see the same code again. Saving or replacing credentials still requires your consent.

In a group, public or shared chat, or if the client cannot privately display images, run this yourself in a **private terminal**:

```bash
switchbot auth qr
switchbot devices list
```

The terminal shows a QR code, countdown and clickable link. Use `--browser` for a private local page or `--ascii` to force terminal display. Keep the same `--profile` or `--config` on both commands. Either option (including `--profile default`) saves or replaces credentials immediately after terminal sign-in; `--config` takes precedence. Otherwise confirm the destination when prompted.

If `switchbot auth --help` lists `login` but not `qr`, use `switchbot auth login` **for profiles only**. For `--config` without QR support, or if login support is unknown, upgrade first with `npm install -g @switchbot/openapi-cli@latest`. Never drop the destination flag. Follow any recovery instructions before starting another login. Never paste secrets or local links in chat. Don't log out first or sign in again just because a network or diagnostic check failed.

The `switchbot-codex-auth` helper checks the active profile. Use the CLI directly for an explicit destination. The helper uses browser login only when the CLI advertises it but not QR, never after cancellation or failure. Restart Codex after connecting. The default MCP server does not expose `auth_login`.

## Verify End-To-End

For a full release-style verification, run:

```bash
switchbot --version
switchbot doctor
switchbot devices list
```

Expected result:

- `switchbot --version` is `3.9.0` or newer
- `switchbot doctor` completes without credential failures
- `switchbot devices list` returns your devices
- Codex can answer the device prompt without asking for secrets

## Uninstall

Remove the plugin entry:

```bash
codex plugin remove switchbot@codex-plugin
```

Older prerelease installs may have used `switchbot@switchbot-skill`; removing
that id is harmless if Codex reports it is not installed.

If you installed the npm package globally and also want to remove the helper
commands:

```bash
npm uninstall -g @switchbot/codex-plugin
```

## Full Uninstall

To remove the plugin, local policy files, and stored login state:

```bash
codex plugin remove switchbot@codex-plugin
switchbot auth logout
```

Optional cleanup:

```bash
npm uninstall -g @switchbot/codex-plugin
npm uninstall -g @switchbot/openapi-cli
```

Key detail: deleting local files under `~/.switchbot` does not automatically
remove credentials from the OS keychain. Use `switchbot auth logout` when you
want a true logout.
