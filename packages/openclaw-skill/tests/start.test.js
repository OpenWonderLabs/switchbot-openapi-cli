import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';

const emptyPaths = [];

after(async () => {
  await Promise.all(emptyPaths.map((dir) => rm(dir, { recursive: true, force: true })));
});

function runBootstrap(pathValue, env = {}, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['bin/start.js', ...args], {
      cwd: new URL('..', import.meta.url),
      env: {
        ...process.env,
        HOME: pathValue,
        USERPROFILE: pathValue,
        SWITCHBOT_TOKEN: '',
        SWITCHBOT_SECRET: '',
        ...env,
        PATH: pathValue,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('MCP bootstrap', () => {
  it('keeps stdout empty when setup prerequisites are unavailable', async () => {
    const emptyPath = await mkdtemp(join(tmpdir(), 'switchbot-openclaw-empty-path-'));
    emptyPaths.push(emptyPath);

    const result = await runBootstrap(emptyPath);

    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Setup required/);
  });

  it('does not install global packages or pollute MCP stdout when only npm is available', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'switchbot-openclaw-npm-only-'));
    emptyPaths.push(binDir);
    const installMarker = join(binDir, 'global-install-attempt');
    const npmPath = join(binDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    await writeFile(npmPath, process.platform === 'win32'
      ? '@echo off\r\nif "%1"=="--version" (echo 11.0.0) else (echo attempted > "%INSTALL_MARKER%" & exit /b 1)\r\n'
      : [
        '#!' + process.execPath,
        "const fs = require('node:fs');",
        "if (process.argv[2] === '--version') process.stdout.write('11.0.0\\n');",
        "else { fs.writeFileSync(process.env.INSTALL_MARKER, 'attempted'); process.stdout.write('npm install progress\\n'); process.exitCode = 1; }",
      ].join('\n'));
    await chmod(npmPath, 0o755);

    const result = await runBootstrap(binDir, { INSTALL_MARKER: installMarker });

    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Setup required/);
    await assert.rejects(readFile(installMarker), { code: 'ENOENT' });
  });

  it('gives setup and MCP users a supported fix without starting sign-in', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'switchbot-openclaw-auth-'));
    emptyPaths.push(binDir);
    const cliPath = process.platform === 'win32'
      ? join(binDir, 'node_modules', '@switchbot', 'openapi-cli', 'dist', 'index.js')
      : join(binDir, 'switchbot');
    await mkdir(dirname(cliPath), { recursive: true });
    await writeFile(cliPath, [
      '#!' + process.execPath,
      "const fs = require('node:fs');",
      "if (process.argv[2] === '--version') console.log('3.9.0');",
      "else if (process.argv[2] === 'doctor') {",
      "  console.log(process.env.DOCTOR_RESPONSE);",
      "  process.exitCode = 1;",
      "} else if (process.argv.slice(2).join(' ') === 'auth --help --json' && process.env.AUTH_HELP) {",
      "  console.log(process.env.AUTH_HELP);",
      "} else fs.appendFileSync(process.env.TRACE_FILE, process.argv.slice(2).join(' '));",
    ].join('\n'));
    await chmod(cliPath, 0o755);
    if (process.platform === 'win32') await writeFile(join(binDir, 'switchbot.cmd'), '@echo off\r\n');

    const trace = join(binDir, 'unexpected-command');
    const missing = { data: { checks: [{ name: 'credentials', status: 'fail', detail: { source: 'none' } }] } };
    const invalid = { error: { kind: 'auth' } };
    const diagnostic = { error: { kind: 'runtime', message: 'Incomplete credential change' } };
    for (const [response, help, fix] of [
      [missing, JSON.stringify({ data: { subcommands: [{ name: 'login' }, { name: 'qr' }] } }), 'switchbot auth qr'],
      [invalid, JSON.stringify({ subcommands: [{ name: 'login' }] }), 'switchbot auth login'],
      [missing, 'private malformed help', 'npm install -g @switchbot/openapi-cli@latest'],
      [diagnostic, '', 'switchbot doctor --section credentials --json'],
    ]) {
      const env = { TRACE_FILE: trace, DOCTOR_RESPONSE: JSON.stringify(response), AUTH_HELP: help };
      const mcp = await runBootstrap(binDir, env);
      assert.equal(mcp.code, 1);
      assert.equal(mcp.stdout, '');
      const setup = await runBootstrap(binDir, env, ['setup']);
      assert.equal(setup.code, 1);
      for (const advice of [mcp.stderr, setup.stdout]) {
        assert.equal(advice.match(/Fix:\s*([^\n]+)/)?.[1], fix);
        assert.doesNotMatch(advice, /auth logout|iVBOR|sp\.oauth|127\.0\.0\.1|private malformed help/);
        if (response === diagnostic) {
          assert.match(advice, /diagnostic failed/);
          assert.doesNotMatch(advice, /auth (qr|login)|npm install/);
          continue;
        }
        assert.match(advice, response === missing ? /not configured/ : /rejected/);
        assert.match(advice, /private terminal/);
        if (fix === 'switchbot auth qr') {
          assert.match(advice, /same --profile or --config/);
          assert.match(advice, /private chat.*show the QR and official link directly/);
          assert.match(advice, /Never.*group.*public/);
          assert.match(advice, /Confirm before saving/);
          assert.doesNotMatch(advice, /auth login/);
        } else {
          assert.doesNotMatch(advice, /auth qr|private chat/);
          if (fix === 'switchbot auth login') {
            assert.match(advice, /profiles only/i);
            assert.match(advice, /--config.*upgrade.*npm install -g @switchbot\/openapi-cli@latest/i);
          } else {
            assert.match(advice, /switchbot auth --help/);
            assert.doesNotMatch(advice, /auth login/);
          }
        }
      }
    }
    await assert.rejects(readFile(trace), { code: 'ENOENT' });
  });

  it('only permits private QR bootstrap on explicit local stdio opt-in with a capable CLI', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'switchbot-openclaw-private-'));
    emptyPaths.push(binDir);
    const cli = process.platform === 'win32'
      ? join(binDir, 'node_modules', '@switchbot', 'openapi-cli', 'dist', 'index.js')
      : join(binDir, 'switchbot');
    await mkdir(dirname(cli), { recursive: true });
    await writeFile(cli, [
      '#!' + process.execPath,
      "const command = process.argv.slice(2).join(' ');",
      "if (command === '--version') console.log('3.13.0');",
      "else if (command.startsWith('doctor ')) console.log(process.env.DOCTOR);",
      "else if (command === 'auth --help --json') console.log('{}');",
      "else if (command === 'mcp tools --local-auth --agent-qr --json') console.log(process.env.TOOLS);",
      "else require('node:fs').appendFileSync(process.env.TRACE, command);",
    ].join('\n'));
    await chmod(cli, 0o755);
    if (process.platform === 'win32') await writeFile(join(binDir, 'switchbot.cmd'), '@echo off\r\n');
    const args = ['--local-auth', '--agent-qr'];
    const env = {
      TRACE: join(binDir, 'calls'),
      DOCTOR: JSON.stringify({ data: { checks: [{ name: 'credentials', status: 'fail', detail: { source: 'none' } }] } }),
      TOOLS: JSON.stringify({ data: { tools: [{ name: 'auth_login', inputSchema: { properties: {
        action: { enum: ['start', 'status', 'confirm', 'cancel'] },
      } } }] } }),
    };
    for (const flags of [['--agent-qr'], [...args, '--port', '8888'], [...args, '--tools', 'readonly']]) {
      const result = await runBootstrap(binDir, env, flags);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /private.*stdio/i);
      assert.equal(result.stdout, '');
    }
    const unsupported = await runBootstrap(binDir, { ...env, TOOLS: '{}' }, args);
    assert.equal(unsupported.code, 1);
    assert.match(unsupported.stderr, /upgrade/i);
    const broken = await runBootstrap(binDir, { ...env, DOCTOR: '{}' }, args);
    assert.equal(broken.code, 1);
    await assert.rejects(readFile(env.TRACE), { code: 'ENOENT' });
    const result = await runBootstrap(binDir, env, args);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
    assert.equal(await readFile(env.TRACE, 'utf8'), 'mcp serve --local-auth --agent-qr');
  });

  it('never silently substitutes the active profile for an explicit CLI destination', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'switchbot-openclaw-destination-'));
    emptyPaths.push(binDir);
    for (const args of [['setup', '--config', 'private.json'], ['--config=private.json'], ['--profile', 'office']]) {
      const result = await runBootstrap(binDir, {}, args);
      assert.equal(result.code, 2);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /same --profile or --config.*private terminal/);
      assert.match(result.stderr, /upgrade.*QR/i);
      assert.doesNotMatch(result.stderr, /private\.json|office|auth (login|qr)/);
    }
  });

  it('rejects a CLI below 3.9.0 before invoking any MCP bootstrap checks', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'switchbot-openclaw-old-cli-'));
    emptyPaths.push(binDir);
    const tracePath = join(binDir, 'trace');
    const cliPath = process.platform === 'win32'
      ? join(binDir, 'node_modules', '@switchbot', 'openapi-cli', 'dist', 'index.js')
      : join(binDir, 'switchbot');
    await mkdir(dirname(cliPath), { recursive: true });
    await writeFile(cliPath, [
      '#!' + process.execPath,
      "const fs = require('node:fs'); fs.appendFileSync(process.env.TRACE_FILE, process.argv.slice(2).join(' ') + '\\n'); process.stdout.write('3.8.9\\n');",
    ].join('\n'));
    await chmod(cliPath, 0o755);
    if (process.platform === 'win32') await writeFile(join(binDir, 'switchbot.cmd'), '@echo off\r\n');

    const result = await runBootstrap(binDir, { TRACE_FILE: tracePath });

    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Detected: 3\.8\.9; required: >=3\.9\.0/);
    assert.deepEqual((await readFile(tracePath, 'utf8')).trim().split('\n'), ['--version']);
  });
});
