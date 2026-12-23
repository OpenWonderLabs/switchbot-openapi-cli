# @switchbot/openclaw-skill

SwitchBot MCP bootstrap bundle for [OpenClaw](https://openclaw.ai). It delegates to the installed `@switchbot/openapi-cli` MCP server and exposes that CLI default MCP profile.

## Prerequisites

- Node.js 18+
- `@switchbot/openapi-cli` >= 3.9.0, installed before the default MCP launcher runs
- SwitchBot credentials. The CLI resolves them in priority order from environment variables, the OS keychain, then its config file.

## Sign in or reconnect

By default this MCP-only bundle checks credentials before launch and requires setup if they are missing. It includes no agent skill.

For a trusted private stdio host with inline images, you can explicitly configure the launcher with both flags.

```bash
switchbot-openclaw --local-auth --agent-qr
```

The launcher checks CLI support and exposes `auth_login` even before first sign-in. Startup never creates a QR. Only enable this mode for a single trusted user. Setup errors still stop startup. If credentials were missing, restart after connecting to start any configured automation daemon.

In a trusted private chat, say **“Sign me in to SwitchBot.”** With CLI access and inline images, the agent shows a QR code and, when available, a clickable official link right away. Private chat history is fine; don't forward the message. Scan with the SwitchBot App or open the link on the CLI computer. Tell the agent when you're done. Check the destination before approving a save or replacement.

In a group, public or shared chat, or if the client cannot privately display images, run this yourself in a **private terminal**:

```bash
switchbot auth qr
switchbot devices list
```

The terminal shows a QR code, countdown and clickable link. Use `--browser` for a private local page or `--ascii` to force terminal display. Keep the same `--profile` or `--config` on both commands. Either option (including `--profile default`) saves or replaces credentials immediately after terminal sign-in; `--config` takes precedence. Otherwise confirm the destination when prompted.

If `switchbot auth --help` lists `login` but not `qr`, use `switchbot auth login` **for profiles only**. For `--config` without QR support, or if login support is unknown, upgrade first with `npm install -g @switchbot/openapi-cli@latest`. Never drop the destination flag. Follow any recovery instructions before starting another login. Never paste secrets or local links in chat. Don't log out first or sign in again just because a network or diagnostic check failed.

For an agent using the CLI, an explicit sign-in request in the private chat described above is sufficient to show the QR. Do not ask for separate display permission. Never start login just because a diagnostic reports missing credentials. Check `switchbot auth qr --help --json` for support. Keep the same profile or config throughout.

1. When Bootstrap advertises Agent login, run `switchbot auth login --agent --json --output <new-private-file.png>`. On older supported CLIs use `switchbot auth qr --no-wait --json --output <new-private-file.png>` outside the workspace (or omit `--output` to render `data.qrPng` from base64). Show the PNG inline, not the path. Include the full, unchanged clickable `data.verificationUrl` if available, `data.expiresAt`, the destination and whether credentials would be replaced. Keep `data.sessionId` private, ask the user to report back after sign-in and end the turn. The CLI removes the temporary image when the session ends.
2. When the user reports completion, check `switchbot auth qr --status <sessionId> --json`. Only in `awaiting_confirmation`, after the user confirms it was them and explicitly approves saving to that destination, run `switchbot auth qr --confirm <sessionId> --json`. To cancel, run `switchbot auth qr --cancel <sessionId> --json`. Never retry login automatically or ask for polling codes, paths, or local pages.
3. Once `connected`, verify with `switchbot devices list --json`, then restart the MCP host.

Don't widen MCP permissions. Only use MCP for sign-in if the server is configured for the requested destination. For a separately configured stdio server with `--local-auth`, `auth_login` uses a private page where the user confirms. If the page does not open, use `action=cancel` when advertised on the original connection and wait for `cancelled` before switching to the terminal. With `--local-auth --agent-qr`, use start instead of a separate CLI session and show its image and optional link under the same private chat rules. Pass its `sessionId` to status, confirm or cancel. Use `action=show` for an explicit redisplay request when advertised. Then verify with `list_devices` after connection.

## Installation

OpenClaw 2026.10.2 accepts this package as a manifest-based Claude bundle.
It is not an OpenClaw native extension and contributes MCP configuration only;
it does not include an OpenClaw skill component. Install from a local directory
or a plain archive, not from an npm package spec.

### Local development directory

```bash
openclaw plugins install --link --force --accept-capabilities ./packages/openclaw-skill
```

### Archive

```bash
npm pack ./packages/openclaw-skill
openclaw plugins install --force --accept-capabilities ./switchbot-openclaw-skill-0.3.1.tgz
```

The prepack hook bundles the installed YAML runtime dependency. Archive
consumers do not need a separate dependency installation for the editor.

Global npm installation is only useful for manually invoking
`switchbot-openclaw` or `switchbot-policy-edit`; it does not register the
bundle with OpenClaw.

After a bundle install, inspect its actual root and verify the underlying CLI
and credentials (`jq` is used here to select the reported path):

```bash
bundle_root="$(openclaw plugins inspect switchbot --json | jq -r '.plugin.rootDir')"
node "$bundle_root/bin/start.js" setup
```

`switchbot-openclaw setup` verifies `@switchbot/openapi-cli` is installed,
at `>=3.9.0`, and authenticated. Safe to re-run.

OpenClaw identifies this bundle by its manifest ID, `switchbot`, rather than
by the npm package name. For archive upgrades, reinstall the new tarball;
`openclaw plugins update switchbot` skips local-directory/archive sources.
If a previous uninstall left the plugin disabled, explicitly enable it.

```bash
openclaw plugins install --force --accept-capabilities ./switchbot-openclaw-skill-0.3.1.tgz
openclaw plugins enable switchbot
openclaw plugins uninstall switchbot
```

## MCP Tools

The bundle does not copy or maintain a tool list. Inspect the installed CLI:

```bash
switchbot mcp tools --tools default --json
```

CLI 3.9.0 exposes 18 default-profile tools, 15 of which are read-only. An
administrator who intentionally needs the broader profile can inspect it with
`switchbot mcp tools --tools all --json` (29 tools). The default bundle
launcher does not enable that broader profile.

## Usage

The server communicates over **stdio** (MCP protocol). OpenClaw launches
the MCP server via `.mcp.json` — stdio launcher (`node ${CLAUDE_PLUGIN_ROOT}/bin/start.js`).

**Default launcher prerequisites**: `bin/start.js` requires an installed CLI
at >=3.9.0 and valid credentials. It writes remediation to stderr and exits
without emitting a non-MCP frame on stdout when either prerequisite is absent.
The explicit setup command verifies the CLI and credentials but does not
install the CLI; install the required CLI yourself before retrying.
On Windows, an installed CLI's npm `.cmd` entry is resolved from PATH to its
JavaScript entrypoint and launched with Node and separate argv, not through a
shell. Local `.bin` and global-prefix layouts with spaces are covered by the
isolated bootstrap smoke. The CI matrix includes native Windows/macOS runs;
their execution has not yet been observed.

To start manually (for debugging):

```bash
node "$bundle_root/bin/start.js"
```

## Policy editor

A local browser-based editor for `~/.config/openclaw/switchbot/policy.yaml`:

```bash
node "$bundle_root/bin/policy-edit.js"
# Opens http://localhost:18799
```

## Configuration

Edit `~/.config/openclaw/switchbot/policy.yaml` to set device aliases, quiet hours, and confirmation rules. See the [Policy section](https://github.com/OpenWonderLabs/switchbot-openapi-cli#policy) of the CLI README.

## License

MIT
