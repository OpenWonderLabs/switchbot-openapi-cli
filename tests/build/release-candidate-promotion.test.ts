import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const exec = promisify(execFile);
const root = '@switchbot/openapi-cli';
const plugin = '@switchbot/codex-plugin';
const integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
const promotionStep = parse(readFileSync('.github/workflows/npm-published-smoke.yml', 'utf8'))
  .jobs.promote.steps.find((step: { id?: string }) => step.id === 'promote').run;

const PACKAGE_OUTCOMES = [
  { name: '@switchbot/openapi-cli', version: '3.9.0', outcome: 'published' },
  { name: '@switchbot/codex-plugin', version: '0.2.0', outcome: 'already-published' },
  { name: '@switchbot/openclaw-skill', version: '0.2.0', outcome: 'already-published' },
  { name: '@switchbot/claude-code-plugin', version: '0.2.0', outcome: 'already-published' },
  { name: '@switchbot/gemini-extension', version: '0.2.0', outcome: 'already-published' },
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function promoteWithRegistry(
  packages: typeof PACKAGE_OUTCOMES,
  registry: Record<string, { latest?: string }>,
  scenario?: 'unavailable' | 'malformed' | 'warm-cache-outage' | 'plugin-advances' | 'cli-advances',
) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'switchbot-promotion-registry-'));
  tempDirs.push(directory);
  const outcomesDirectory = path.join(directory, 'outcomes');
  const outcomes = path.join(outcomesDirectory, 'release-candidate-outcomes.json');
  const gates = path.join(outcomesDirectory, 'gates.json');
  const output = path.join(directory, 'github-output');
  const report = path.join(directory, 'release-promotion.json');
  mkdirSync(outcomesDirectory);
  writeFileSync(output, '');
  const requests: { method?: string; url: string }[] = [];
  const state = structuredClone(registry);
  let offline = false;
  writeFileSync(outcomes, JSON.stringify({ schemaVersion: 1, packages }));
  writeFileSync(gates, JSON.stringify({ candidates: Object.fromEntries(packages.map(item => [
    `${item.name}@${item.version}`, { artifact: 'passed', 'exact-candidate': 'passed', 'required-host': 'passed' },
  ])) }));
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const url = decodeURIComponent(request.url ?? '/');
    requests.push({ method: request.method, url });
    if (request.method === 'GET') {
      if (offline) { request.socket.destroy(); return; }
      if (scenario === 'unavailable') { response.writeHead(503); response.end('{}'); return; }
      if (scenario === 'malformed') { response.end('invalid-json'); return; }
      response.setHeader('Cache-Control', scenario === 'warm-cache-outage' ? 'public, max-age=300' : 'no-store');
      const name = url.startsWith('/-/package/') ? url.slice('/-/package/'.length, -'/dist-tags'.length) : url.slice(1);
      const candidate = packages.find(item => item.name === name);
      if (!candidate) { response.writeHead(404); response.end('{}'); return; }
      const tags = { next: candidate.version, ...state[name] };
      const versions = new Set([candidate.version, ...(state[name]?.latest ? [state[name].latest] : [])]);
      response.end(JSON.stringify(url.startsWith('/-/package/') ? tags : {
        name, 'dist-tags': tags, versions: Object.fromEntries([...versions].map(version => [
          version, { name, version, dist: { integrity } },
        ])),
      }));
    } else if (request.method === 'PUT' && url.endsWith('/dist-tags/latest')) {
      const name = url.slice('/-/package/'.length, -'/dist-tags/latest'.length);
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        state[name] = { ...state[name], latest: JSON.parse(body) };
        if (scenario === 'plugin-advances' && name === root) state[plugin].latest = '1.2.0';
        if (scenario === 'cli-advances' && name === plugin) state[root].latest = '3.10.0';
        response.end('{}');
      });
    } else {
      response.writeHead(404);
      response.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Registry fixture did not bind TCP');
  try {
    const env = {
      ...process.env, NODE_AUTH_TOKEN: 'offline-fixture',
      NPM_CONFIG_REGISTRY: `http://127.0.0.1:${address.port}`,
      NPM_CONFIG_USERCONFIG: path.join(directory, 'isolated.npmrc'),
      NPM_CONFIG_CACHE: path.join(directory, 'npm-cache'), NPM_CONFIG_FETCH_RETRIES: '0',
      RUNNER_TEMP: directory, GITHUB_OUTPUT: output,
    };
    if (scenario === 'warm-cache-outage') {
      const { stdout } = await exec('npm', ['view', root + '@3.9.0', '--json', '--prefer-online'], { env });
      const metadata = JSON.parse(stdout);
      expect(Array.isArray(metadata) ? metadata[0] : metadata).toMatchObject({
        'dist-tags': { latest: '3.9.0' }, dist: { integrity },
      });
      offline = true;
      requests.length = 0;
    }
    const child = spawn('bash', ['-ec', promotionStep], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [status] = await once(child, 'close');
    if (scenario === 'warm-cache-outage') {
      const verifyDigest = exec(process.execPath, ['--input-type=module', '-e', `
        import { readRegistryView } from './scripts/release-artifacts.mjs';
        const result = readRegistryView('${root}@3.9.0');
        process.stdout.write(result.stdout);
        process.exitCode = result.status ?? 1;
      `], { env });
      await expect(verifyDigest).rejects.toMatchObject({ code: 1 });
    }
    return {
      result: { status, stdout, stderr }, registry: state, requests,
      promotionOutput: readFileSync(output, 'utf8'),
      report: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : undefined,
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('release candidate promotion', () => {
  it('blocks promotion during a registry outage even with fresh cached tags at target', async () => {
    const promotion = await promoteWithRegistry(PACKAGE_OUTCOMES, { [root]: { latest: '3.9.0' } }, 'warm-cache-outage');
    expect(promotion.result.status, promotion.result.stderr).toBe(1);
    expect(promotion.promotionOutput).toBe('');
    expect(promotion.report).toMatchObject({
      status: 'failed', stage: 'latest-preflight', packages: [{ name: root, status: 'unknown' }],
    });
    expect(promotion.requests).toContainEqual({ method: 'GET', url: '/' + root });
    expect(promotion.requests.filter(request => request.method !== 'GET')).toEqual([]);
  });

  it('does not overwrite plugin latest advanced externally during the CLI update', async () => {
    const packages = PACKAGE_OUTCOMES.map(item => item.name === plugin
      ? { ...item, outcome: 'published', version: '1.1.0' } : item);
    const promotion = await promoteWithRegistry(packages, { [root]: { latest: '3.8.1' }, [plugin]: { latest: '1.0.0' } },
      'plugin-advances');
    expect(promotion.registry).toEqual({ [root]: { latest: '3.9.0' }, [plugin]: { latest: '1.2.0' } });
    expect(promotion.result.status, promotion.result.stderr).toBe(1);
    expect(promotion.promotionOutput).toBe('');
    expect(promotion.requests.filter(request => request.method === 'PUT').map(request => request.url))
      .toEqual(['/-/package/' + root + '/dist-tags/latest']);
    expect(promotion.report).toMatchObject({
      status: 'failed', stage: 'latest-update',
      packages: [{ name: root, status: 'confirmed' }, { name: plugin, status: 'pending', observedLatest: '1.2.0' }],
    });
  });

  it('blocks completion when the CLI advances externally while the plugin is updated', async () => {
    const packages = PACKAGE_OUTCOMES.map(item => item.name === plugin
      ? { ...item, outcome: 'published', version: '1.1.0' } : item);
    const promotion = await promoteWithRegistry(packages, { [root]: { latest: '3.9.0' }, [plugin]: { latest: '1.0.0' } },
      'cli-advances');
    expect(promotion.registry).toEqual({ [root]: { latest: '3.10.0' }, [plugin]: { latest: '1.1.0' } });
    expect(promotion.result.status, promotion.result.stderr).toBe(1);
    expect(promotion.promotionOutput).toBe('');
    expect(promotion.requests.filter(request => request.method === 'PUT').map(request => request.url))
      .toEqual(['/-/package/' + plugin + '/dist-tags/latest']);
    expect(promotion.report).toMatchObject({
      status: 'failed', stage: 'latest-final-verification',
      packages: [{ name: root, status: 'pending', observedLatest: '3.10.0' }, { name: plugin, status: 'confirmed' }],
    });
  });

  it('rejects a stale package before changing any candidate latest tags', async () => {
    const registry = {
      '@switchbot/openapi-cli': { latest: '3.8.1' },
      '@switchbot/codex-plugin': { latest: '0.3.0' },
    };
    const candidate = PACKAGE_OUTCOMES.map(item => item.name === '@switchbot/codex-plugin'
      ? { ...item, outcome: 'published' } : item);
    const promotion = await promoteWithRegistry(candidate, registry);
    expect(promotion.result.status).toBe(1);
    expect(promotion.registry).toEqual(registry);
    expect(promotion.requests.every(request => request.method === 'GET')).toBe(true);
  });

  it.each([
    [undefined, '3.9.0', true],
    ['3.9.0', '3.9.0', true],
    ['3.9.0', '3.10.0', true],
    ['3.9.0-beta.10', '3.9.0-beta.2', false],
    ['3.9.0', '3.9.0-beta.1', false],
    ['invalid', '3.9.0', false],
    ['3.9.0', 'invalid', false],
  ] as const)('guards latest=%s against candidate=%s', async (latest, version, allowed) => {
    const registry = { '@switchbot/openapi-cli': latest === undefined ? {} : { latest } };
    const packages = PACKAGE_OUTCOMES.map(item => item.name === '@switchbot/openapi-cli' ? { ...item, version } : item);
    const promotion = await promoteWithRegistry(packages, registry);
    expect(promotion.result.status, promotion.result.stderr).toBe(allowed ? 0 : 1);
    expect(promotion.registry).toEqual(allowed ? { '@switchbot/openapi-cli': { latest: version } } : registry);
    expect(promotion.requests.filter(request => request.method === 'PUT')).toHaveLength(allowed && latest !== version ? 1 : 0);
  });

  it.each([
    ['@switchbot/openapi-cli', '3.10.0-beta.1', '3.9.0'],
    ['@switchbot/openapi-cli', '3.9.0-rc.1', '3.9.0'],
    ['@switchbot/openapi-cli', '3.10.0-rc.1', undefined],
    ['@switchbot/codex-plugin', '0.3.0-beta.1', '0.2.0'],
    ['@switchbot/codex-plugin', '0.3.0-rc.1', undefined],
  ] as const)('blocks all registry access for prerelease %s@%s with latest=%s', async (name, version, latest) => {
    const packages = PACKAGE_OUTCOMES.map(item => item.name === name ? { ...item, version, outcome: 'published' } : item);
    const registry = { '@switchbot/openapi-cli': { latest: '3.8.1' }, [name]: { latest } };
    const promotion = await promoteWithRegistry(packages, registry);
    expect(promotion.result.status).toBe(1);
    expect(promotion.result.stderr).toContain(`Stable latest promotion requires a stable version: ${name}@${version}`);
    expect(promotion.requests).toEqual([]);
    expect(promotion.registry).toEqual(registry);
  });

  it('promotes a newer CLI while leaving already-published plugin tags unchanged', async () => {
    const promotion = await promoteWithRegistry(PACKAGE_OUTCOMES, {
      '@switchbot/openapi-cli': { latest: '3.8.1' },
      '@switchbot/codex-plugin': { latest: '0.3.0' },
    });
    expect(promotion.result.status, promotion.result.stderr).toBe(0);
    expect(promotion.registry).toEqual({
      '@switchbot/openapi-cli': { latest: '3.9.0' },
      '@switchbot/codex-plugin': { latest: '0.3.0' },
    });
    const put = promotion.requests.findIndex(request => request.method === 'PUT');
    expect(put).toBeGreaterThanOrEqual(0);
    expect(promotion.requests.slice(put + 1)).toContainEqual({ method: 'GET', url: '/@switchbot/openapi-cli' });
    expect(JSON.parse(promotion.result.stdout)).toEqual({
      published: ['@switchbot/openapi-cli@3.9.0'],
      alreadyPublished: [
        '@switchbot/codex-plugin@0.2.0', '@switchbot/openclaw-skill@0.2.0',
        '@switchbot/claude-code-plugin@0.2.0', '@switchbot/gemini-extension@0.2.0',
      ],
    });
  });

  it.each(['unavailable', 'malformed'] as const)('blocks promotion when registry metadata is %s', async error => {
    const registry = { '@switchbot/openapi-cli': { latest: '3.8.1' } };
    const promotion = await promoteWithRegistry(PACKAGE_OUTCOMES, registry, error);
    expect(promotion.result.status).toBe(1);
    expect(promotion.registry).toEqual(registry);
  });

  it('rejects passed host evidence from a different candidate', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'switchbot-release-evidence-'));
    tempDirs.push(directory);
    const outcomes = path.join(directory, 'outcomes.json');
    const evidence = path.join(directory, 'host-evidence.json');
    const gates = path.join(directory, 'gates.json');
    writeFileSync(outcomes, JSON.stringify({ schemaVersion: 1, packages: PACKAGE_OUTCOMES }));
    writeFileSync(evidence, JSON.stringify({
      status: 'passed',
      candidate: {
        cliVersion: '3.8.1',
        packages: { codex: '0.1.0', claude: '0.1.0', gemini: '0.1.0', openclaw: '0.1.0' },
      },
      hosts: ['codex', 'claude', 'gemini', 'openclaw'].map((name) => ({ name, status: 'passed' })),
    }));

    const result = spawnSync(process.execPath, [
      'scripts/release-candidate.mjs', 'create-gates', '--outcomes', outcomes, '--host-evidence', evidence, '--gates', gates,
    ], { cwd: process.cwd(), encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(existsSync(gates)).toBe(false);
  });

  it("accepts matching readonly evidence for the published candidate", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "switchbot-release-evidence-success-"));
    tempDirs.push(directory);
    const outcomes = path.join(directory, "outcomes.json");
    const evidence = path.join(directory, "host-evidence.json");
    const gates = path.join(directory, "gates.json");
    writeFileSync(outcomes, JSON.stringify({ schemaVersion: 1, packages: PACKAGE_OUTCOMES }));
    writeFileSync(evidence, JSON.stringify({
      status: "passed",
      candidate: {
        cliVersion: "3.9.0",
        packages: { codex: "0.2.0", claude: "0.2.0", gemini: "0.2.0", openclaw: "0.2.0" },
      },
      hosts: ["codex", "claude", "gemini", "openclaw"].map((name) => ({
        name,
        status: "passed",
        readonly: { tool: "device_history", mode: "raw", resultShape: "devices", deviceCount: 0 },
      })),
    }));

    const result = spawnSync(process.execPath, [
      "scripts/release-candidate.mjs", "create-gates", "--outcomes", outcomes, "--host-evidence", evidence, "--gates", gates,
    ], { cwd: process.cwd(), encoding: "utf8" });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(gates, "utf8"))).toEqual({
      candidates: {
        "@switchbot/openapi-cli@3.9.0": {
          artifact: "passed", "exact-candidate": "passed", "required-host": "passed",
        },
      },
    });
  });

  it("rejects list-only host evidence for an otherwise matching candidate", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "switchbot-release-evidence-list-only-"));
    tempDirs.push(directory);
    const outcomes = path.join(directory, "outcomes.json");
    const evidence = path.join(directory, "host-evidence.json");
    const gates = path.join(directory, "gates.json");
    writeFileSync(outcomes, JSON.stringify({ schemaVersion: 1, packages: PACKAGE_OUTCOMES }));
    writeFileSync(evidence, JSON.stringify({
      status: "passed",
      candidate: {
        cliVersion: "3.9.0",
        packages: { codex: "0.2.0", claude: "0.2.0", gemini: "0.2.0", openclaw: "0.2.0" },
      },
      hosts: ["codex", "claude", "gemini", "openclaw"].map((name) => ({ name, status: "passed", tools: ["device_diary", "device_history"] })),
    }));

    const result = spawnSync(process.execPath, [
      "scripts/release-candidate.mjs", "create-gates", "--outcomes", outcomes, "--host-evidence", evidence, "--gates", gates,
    ], { cwd: process.cwd(), encoding: "utf8" });

    expect(result.status).toBe(1);
    expect(existsSync(gates)).toBe(false);
  });

  it('blocks dist-tags until exact candidate and every required host pass', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'switchbot-release-candidate-'));
    tempDirs.push(directory);
    const outcomes = path.join(directory, 'outcomes.json');
    const gatesFile = path.join(directory, 'gates.json');
    const npmLog = path.join(directory, 'npm.log');
    const npmBin = path.join(directory, 'npm');
    writeFileSync(outcomes, JSON.stringify({ schemaVersion: 1, packages: PACKAGE_OUTCOMES }));
    writeFileSync(npmBin, `#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"${npmLog}\"\n`);
    chmodSync(npmBin, 0o755);

    const runPromotion = (gateState: Record<string, string>) => {
      writeFileSync(gatesFile, JSON.stringify(gateManifest(gateState)));
      return spawnSync(process.execPath, [
        'scripts/release-candidate.mjs', 'promote', '--outcomes', outcomes, '--gates', gatesFile,
      ], {
        cwd: process.cwd(),
        env: { ...process.env, NODE_AUTH_TOKEN: 'offline-fixture', PATH: `${directory}:${process.env.PATH}` },
        encoding: 'utf8',
      });
    };

    const required = Object.fromEntries(PACKAGE_OUTCOMES.flatMap(({ name, version }) => {
      const candidate = `${name}@${version}`;
      return ['artifact', 'exact-candidate', 'required-host'].map((gate) => [
        `${candidate}:${gate}`,
        'passed',
      ]);
    }));
    const gateManifest = (overrides: Record<string, string>) => ({
      candidates: Object.fromEntries(PACKAGE_OUTCOMES.map(({ name, version }) => {
        const candidate = `${name}@${version}`;
        return [candidate, Object.fromEntries(['artifact', 'exact-candidate', 'required-host'].map((gate) => [
          gate,
          overrides[`${candidate}:${gate}`] ?? 'passed',
        ]))];
      })),
    });

    const exactCandidateFailure = runPromotion({
      ...required,
      '@switchbot/openapi-cli@3.9.0:exact-candidate': 'failed',
    });
    expect(exactCandidateFailure.status).toBe(1);
    expect(() => readFileSync(npmLog, 'utf8')).toThrow();

    const requiredHostFailure = runPromotion({
      ...required,
      '@switchbot/openapi-cli@3.9.0:exact-candidate': 'passed',
      '@switchbot/openapi-cli@3.9.0:required-host': 'failed',
    });
    expect(requiredHostFailure.status).toBe(1);
    expect(() => readFileSync(npmLog, 'utf8')).toThrow();

    writeFileSync(outcomes, JSON.stringify({
      schemaVersion: 1,
      packages: PACKAGE_OUTCOMES.map((item) => item.name === '@switchbot/codex-plugin'
        ? { ...item, outcome: 'failed' }
        : item),
    }));
    const failedPlugin = runPromotion(required);
    expect(failedPlugin.status).toBe(1);
    expect(() => readFileSync(npmLog, 'utf8')).toThrow();
  });
});
