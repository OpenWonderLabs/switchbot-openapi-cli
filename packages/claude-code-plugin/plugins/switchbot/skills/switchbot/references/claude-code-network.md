# Claude Code network access for SwitchBot

Claude Code automatically manages the SwitchBot MCP server process and its
network access via the `.mcp.json` file bundled with this plugin. No manual
configuration file changes are required.

## If you see network errors in the MCP server output

The MCP server requires outbound HTTPS to `api.switch-bot.com`. Check:

1. **CLI installed:** `switchbot --version` — should print `3.9.0` or later
2. **Credentials configured:** `switchbot doctor --section credentials --json` — inspect the credentials row
3. **Network connectivity:** outbound HTTPS to `api.switch-bot.com` must be allowed

Network failures are not a reason to log in again. If credentials are missing
or rejected, follow the skill's **Credentials** guidance. For private terminal
sign-in, keep the same `--profile` or `--config` on both commands. Upgrade
first if CLI support is unknown or `--config` requires a newer CLI with QR
support. When QR is available, ask the user to run:

```bash
switchbot auth qr
switchbot devices list
```

Then reload Claude Code to restart the MCP server.
