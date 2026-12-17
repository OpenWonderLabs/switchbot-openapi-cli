# @switchbot/claude-code-plugin

SwitchBot plugin for [Claude Code](https://claude.ai/claude-code). The full plugin loads the SwitchBot skill and its default-profile MCP server. MCP-only setup registers only the server; it does not load the skill.

## Full plugin installation

Use the marketplace path when you want the skill, its safety guidance, and the default MCP server together. Clone the repository, then register the package directory as the marketplace:

~~~bash
git clone https://github.com/OpenWonderLabs/switchbot-openapi-cli.git
claude plugin marketplace add ./switchbot-openapi-cli/packages/claude-code-plugin
claude plugin install switchbot@switchbot
~~~

Confirm that Claude Code discovered the plugin and its skill:

~~~bash
claude plugin list
claude plugin details switchbot
~~~

For a temporary local development session, load the plugin directory directly:

~~~bash
claude --plugin-dir ./switchbot-openapi-cli/packages/claude-code-plugin/plugins/switchbot
~~~

The plugin never installs the CLI or starts authentication automatically. Install the CLI and authenticate explicitly before controlling devices:

~~~bash
npm install -g @switchbot/openapi-cli@^3.9.0
~~~

## Sign in or reconnect

In a trusted private chat, say **“Sign me in to SwitchBot.”** With CLI access and inline images, the agent shows a QR code and, when available, a clickable official link right away. Private chat history is fine; don't forward the message. Scan with the SwitchBot App or open the link on the CLI computer. Tell the agent when you're done. Check the destination before approving a save or replacement.

You can give the agent prior permission in this private chat to start sign-in when a device request needs credentials. The agent can show the QR immediately and continue the pending request after approval and safety checks. If the image did not appear, ask to see the same code again. Saving or replacing credentials still requires your consent.

In a group, public or shared chat, or if the client cannot privately display images, run this yourself in a **private terminal**:

~~~bash
switchbot auth qr
switchbot devices list
~~~

The terminal shows a QR code, countdown and clickable link. Use `--browser` for a private local page or `--ascii` to force terminal display. Keep the same `--profile` or `--config` on both commands. Either option (including `--profile default`) saves or replaces credentials immediately after terminal sign-in; `--config` takes precedence. Otherwise confirm the destination when prompted.

If `switchbot auth --help` lists `login` but not `qr`, use `switchbot auth login` **for profiles only**. For `--config` without QR support, or if login support is unknown, upgrade first with `npm install -g @switchbot/openapi-cli@latest`. Never drop the destination flag. Follow any recovery instructions before starting another login. Never paste secrets or local links in chat. Don't log out first or sign in again just because a network or diagnostic check failed.

The `switchbot-claude-auth` helper checks the active profile. Use the CLI directly for an explicit destination. The helper uses browser login only when the CLI advertises it but not QR, never after cancellation or failure. The default MCP server does not expose `auth_login`.

## MCP-only setup

Use this path when you want MCP tools without the plugin skill:

~~~bash
npm install -g @switchbot/openapi-cli@^3.9.0
claude mcp add switchbot -- switchbot mcp serve
switchbot auth qr
~~~

The default MCP profile intentionally exposes the minimal read and action tool set. It does not enable every admin tool. Use CLI policy commands when a workflow needs policy validation, or consciously configure a separate MCP server with the required tool profile.

## Requirements

- Node.js >= 18
- @switchbot/openapi-cli >= 3.9.0
- Claude Code with plugin marketplace or plugin-directory support for the full-plugin path

## Verify

~~~bash
switchbot --version
switchbot doctor
~~~

Restart Claude Code after installing or changing an MCP configuration. After sign-in, verify access with `switchbot devices list` or ask Claude Code to list your SwitchBot devices.

## Uninstall

~~~bash
claude plugin uninstall switchbot@switchbot
claude plugin marketplace remove switchbot
~~~

For MCP-only setup, remove the named SwitchBot MCP server with Claude Code's MCP management command. Removing the plugin or MCP registration does not remove CLI credentials; use switchbot auth logout only when you intend to remove them.

## Release metadata

Bump the npm package, packaged marketplace, embedded plugin manifest, and repository
root marketplace versions together. `npm pack`/`npm publish` reject stale packaged
metadata; the repository's `npm run verify:release` also checks the GitHub marketplace.

## Related packages

- [@switchbot/openapi-cli](https://www.npmjs.com/package/@switchbot/openapi-cli) — CLI and MCP server
- [@switchbot/gemini-extension](https://www.npmjs.com/package/@switchbot/gemini-extension) — Gemini CLI extension
- [@switchbot/codex-plugin](https://www.npmjs.com/package/@switchbot/codex-plugin) — OpenAI Codex CLI variant
