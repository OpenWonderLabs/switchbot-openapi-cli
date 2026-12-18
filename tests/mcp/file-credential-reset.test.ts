import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it } from 'vitest';

// Run both commands against the same disposable file store, never a native
// keychain. Only substitute the cloud adapter and let the OS choose a port.
const entry = `
  import fs from 'node:fs';
  import http from 'node:http';
  import axios from 'axios';
  Object.defineProperty(process, 'platform', { value: 'linux' });
  axios.defaults.adapter = async config => {
    fs.appendFileSync(process.env.REQUEST_LOG, config.url + '\\n');
    const deviceName = config.headers.Authorization === 'fixture-token' ? 'Office' : 'Other';
    const body = { deviceList: [{ deviceId: 'BOT1', deviceType: 'Bot', deviceName }], infraredRemoteList: [] };
    return { status: 200, statusText: 'OK', headers: {}, config, data: { statusCode: 100, body } };
  };
  if (process.send) {
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (_port, host, callback) {
      return listen.call(this, 0, host, () => {
        process.send(this.address().port);
        callback();
      });
    };
  }
  process.argv.splice(1, 0, 'switchbot');
  process.execArgv = [];
  // The entrypoint parses argv immediately, so load it only after installing the fixture boundaries.
  await import('./src/index.ts');
`;

it.each([
  ['stdio', 'default'], ['stdio', '--config'], ['http', 'default'], ['http', '--config'],
] as const)('%s MCP survives another process resetting %s file credentials', async (transport, destination) => {
  const home = mkdtempSync(join(tmpdir(), 'switchbot-mcp-reset-'));
  const config = destination === 'default' ? join(home, '.switchbot', 'config.json') : join(home, 'override.json');
  const env = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, PATH: '', SWITCHBOT_TOKEN: '', SWITCHBOT_SECRET: '',
    SWITCHBOT_MCP_TOKEN: 'fixture-bearer', REQUEST_LOG: join(home, 'requests.log'),
  };
  const cli = ['--import', 'tsx', '--input-type=module', '--eval', entry, '--',
    ...(destination === 'default' ? [] : ['--config', config]), '--no-quota'];
  // Disable optional MQTT; GET requests still pass through real signing.
  const serve = [...cli, '--dry-run', 'mcp', 'serve'];
  const client = new Client({ name: 'reset-fixture', version: '1' });
  let httpServer: ChildProcess | undefined;
  try {
    mkdirSync(join(home, '.switchbot'));
    writeFileSync(config, JSON.stringify({ token: 'fixture-token', secret: 'fixture-secret' }));
    if (transport === 'stdio') {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: serve, env, stderr: 'pipe' }));
    } else {
      httpServer = spawn(process.execPath, [...serve, '--port', '1'], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      const [port] = await Promise.race([
        once(httpServer, 'message'),
        once(httpServer, 'exit').then(([code]) => { throw new Error(`HTTP MCP exited before listening: ${code}`); }),
      ]);
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${env.SWITCHBOT_MCP_TOKEN}` } },
      }));
    }
    const inventory = { name: 'list_devices', arguments: {} };
    expect((await client.callTool(inventory)).structuredContent).toMatchObject({ deviceList: [{ deviceName: 'Office' }] });

    const reset = spawn(process.execPath, [...cli, 'reset', '--yes'], { env, stdio: 'ignore', timeout: 8_000 });
    const [code] = await once(reset, 'exit');
    expect(code).toBe(0);
    expect(existsSync(config)).toBe(false);
    expect(await client.callTool(inventory)).toMatchObject({
      isError: true,
      structuredContent: { error: {
        kind: 'runtime', code: 1, message: expect.stringContaining('No credentials configured'),
        context: { recovery: { reason: 'AUTH_REQUIRED', action: 'offer_sign_in', requiresPrivateChat: true } },
      } },
    });
    const offline = await client.callTool({ name: 'search_catalog', arguments: { query: 'Bot', limit: 1 } });
    expect(offline.structuredContent).toMatchObject({ total: 1 });
    expect(readFileSync(env.REQUEST_LOG, 'utf8')).toBe('/v1.1/devices\n');
  } finally {
    await client.close();
    httpServer?.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);
