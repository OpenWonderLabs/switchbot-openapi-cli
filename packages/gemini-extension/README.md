# SwitchBot Gemini CLI Extension

Gemini CLI extension for SwitchBot smart-home control through the SwitchBot MCP server. The extension supplies context and slash commands in addition to the default MCP tool profile.

## Install the full extension

Gemini CLI installs extensions from a local directory or Git repository source, not from an npm package specifier. For a local installation, clone the repository and pass the directory that contains gemini-extension.json:

~~~bash
git clone https://github.com/OpenWonderLabs/switchbot-openapi-cli.git
npm install -g @switchbot/openapi-cli@^3.9.0
gemini extensions install ./switchbot-openapi-cli/packages/gemini-extension
~~~

For iterative local development, use a link instead of a copied installation:

~~~bash
gemini extensions link ./switchbot-openapi-cli/packages/gemini-extension
~~~

Restart Gemini CLI after installing, updating, or changing the extension. Confirm that it is active:

~~~bash
gemini extensions list
switchbot gemini doctor
~~~

## MCP-only setup

Use MCP-only setup when you want SwitchBot tools without the extension context or slash commands:

~~~bash
npm install -g @switchbot/openapi-cli@^3.9.0
switchbot gemini setup
~~~

This adds SwitchBot to the Gemini settings MCP configuration. It intentionally does not install the extension and does not enable every admin tool.

If an active SwitchBot extension already provides the server, Gemini settings take precedence only when they define the same server name. The doctor command reports an active extension as configured and does not add a competing MCP-only entry. Disable or remove the extension before choosing MCP-only setup, or remove the MCP-only entry before using the extension as the provider.

## Credentials

In a trusted private chat, say **“Sign me in to SwitchBot.”** With CLI access and inline images, the agent shows a QR code and, when available, a clickable official link right away. Private chat history is fine; don't forward the message. Scan with the SwitchBot App or open the link on the CLI computer. Tell the agent when you're done. Check the destination before approving a save or replacement.

You can give the agent prior permission in this private chat to start sign-in when a device request needs credentials. The agent can show the QR immediately and continue the pending request after approval and safety checks. If the image did not appear, ask to see the same code again. Saving or replacing credentials still requires your consent.

In a group, public or shared chat, or if the client cannot privately display images, run this yourself in a **private terminal**:

~~~bash
switchbot auth qr
switchbot devices list
~~~

The terminal shows a QR code, countdown and clickable link. Use `--browser` for a private local page or `--ascii` to force terminal display. Keep the same `--profile` or `--config` on both commands. Either option (including `--profile default`) saves or replaces credentials immediately after terminal sign-in; `--config` takes precedence. Otherwise confirm the destination when prompted.

If `switchbot auth --help` lists `login` but not `qr`, use `switchbot auth login` **for profiles only**. For `--config` without QR support, or if login support is unknown, upgrade first with `npm install -g @switchbot/openapi-cli@latest`. Never drop the destination flag. Follow any recovery instructions before starting another login. Never paste secrets or local links in chat. Don't log out first or sign in again just because a network or diagnostic check failed.

The default MCP server does not expose `auth_login`. Leave the optional Gemini credential settings empty to use the CLI's stored login.

The CLI resolves credentials in this order: environment variables, OS keychain, then its configuration file. Gemini extension settings provide the environment-variable values when configured. Leaving those settings empty does not prevent the CLI from using keychain or configuration-file credentials. Never copy a token or secret from a configuration file into chat.

## Requirements

- Node.js >= 18
- @switchbot/openapi-cli >= 3.9.0
- A currently supported Gemini CLI installation with extension support

## Verify

~~~bash
switchbot --version
switchbot doctor
gemini extensions list
switchbot gemini doctor
~~~

## Uninstall

~~~bash
gemini extensions uninstall switchbot
~~~

For MCP-only setup, remove the named SwitchBot entry from mcpServers in the Gemini settings file. Removing an extension or MCP server does not remove CLI credentials; run switchbot auth logout only when you intend to remove them.

## Related packages

- [@switchbot/openapi-cli](https://www.npmjs.com/package/@switchbot/openapi-cli) — CLI and MCP server
- [@switchbot/claude-code-plugin](https://www.npmjs.com/package/@switchbot/claude-code-plugin) — Claude Code variant
- [@switchbot/codex-plugin](https://www.npmjs.com/package/@switchbot/codex-plugin) — OpenAI Codex CLI variant
