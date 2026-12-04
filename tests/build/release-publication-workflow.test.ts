import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const digest = (data: string | Buffer) => createHash('sha512').update(data).digest('hex');
const sri = (data: string) => 'sha512-' + Buffer.from(digest(data), 'hex').toString('base64');
const fixturePackages = [
  ['@switchbot/openapi-cli', '', '3.12.0'],
  ['@switchbot/codex-plugin', 'packages/codex-plugin', '0.2.1'],
  ['@switchbot/openclaw-skill', 'packages/openclaw-skill', '0.3.0'],
  ['@switchbot/claude-code-plugin', 'packages/claude-code-plugin', '0.4.0'],
  ['@switchbot/gemini-extension', 'packages/gemini-extension', '0.5.0'],
];
const rootSpec = '@switchbot/openapi-cli@3.12.0';
const newPlugin = '@switchbot/codex-plugin@0.2.1';

async function withRelease(test: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  const fixture = await createFixture();
  try { await test(fixture); }
  finally { await fixture.close(); }
}

async function createFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'switchbot release fixture-'));
  const candidate = join(directory, 'candidate');
  const bundle = join(directory, 'bundle');
  const outcomes = join(directory, 'outcomes');
  const npmState = join(directory, 'registry.json');
  const gates = join(directory, 'gates.json');
  const evidence = join(directory, 'hosts.json');
  const writes = () => readJson(npmState).writes;
  const updateNpm = (update: (state: ReturnType<typeof readJson>) => void) => {
    const state = readJson(npmState);
    update(state);
    writeFileSync(npmState, JSON.stringify(state));
  };
  const packageRecords = fixturePackages.map(([name, relative, version]) => {
    const file = join(candidate, relative, 'package.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ name, version }));
    const bytes = JSON.stringify({ name, version, fixture: true });
    return [relative, { name, version, bytes, integrity: sri(bytes) }] as const;
  });
  writeFileSync(join(candidate, 'package-lock.json'), JSON.stringify({
    name: '@switchbot/openapi-cli', version: '3.12.0', packages: Object.fromEntries(packageRecords),
  }));
  writeFileSync(join(candidate, 'CHANGELOG.md'), '# Changelog\n\n## [3.12.0]\n\n### Changed (BREAKING)\n\n- Fixture\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: candidate, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Release fixture');
  const revision = git('rev-parse', 'HEAD');
  const npm = join(directory, 'npm');
  writeFileSync(npm, '#!' + process.execPath + '\n' + readFileSync('tests/fixtures/release-npm.cjs', 'utf8'));
  chmodSync(npm, 0o755);
  const entries = packageRecords.map(([, item]) => item);
  writeFileSync(npmState, JSON.stringify({
    source: Object.fromEntries(entries.map(item => [item.name, item])),
    registry: Object.fromEntries(entries.slice(2).map(item => [item.name + '@' + item.version, item])),
    tags: { '@switchbot/openapi-cli': { latest: '3.11.1' }, ...Object.fromEntries(entries.slice(2).map(item => [
      item.name, { latest: item.version, next: '0.1.0' },
    ])) },
    writes: [],
  }));
  let tagged: string | null = null;
  let release: { tag_name: string; prerelease: boolean; draft: boolean } | null = null;
  const server = createServer(async (req, res) => {
    const route = req.url?.replace('/repos/example/switchbot/', '');
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (route === 'git/ref/tags/v3.12.0' && tagged) {
      res.end(JSON.stringify({ ref: 'refs/tags/v3.12.0', object: { type: 'commit', sha: tagged } }));
    } else if (route === 'git/refs' && req.method === 'POST') {
      const data = JSON.parse(body);
      updateNpm(state => state.writes.push({ type: 'tag', ...data }));
      tagged = data.sha;
      res.writeHead(201).end('{}');
    } else if (route === 'releases/tags/v3.12.0' && release) {
      res.end(JSON.stringify(release));
    } else if (route === 'releases' && req.method === 'POST') {
      release = JSON.parse(body);
      updateNpm(state => state.writes.push({ type: 'release', ...release }));
      res.writeHead(201).end(body);
    } else {
      res.writeHead(404).end('{}');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture did not bind');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: directory + ':' + process.env.PATH, FIXTURE_NPM: npmState,
    HOME: directory, USERPROFILE: directory, GITHUB_REPOSITORY: 'example/switchbot',
    GITHUB_API_URL: 'http://127.0.0.1:' + address.port, GH_TOKEN: 'fixture',
    NODE_AUTH_TOKEN: 'fixture', DRY_RUN: 'false', RELEASE_TAG: 'v3.12.0', EXPECTED_SHA: revision,
    GITHUB_SHA: revision, GITHUB_WORKFLOW_SHA: revision, GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '1',
  };
  async function run(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    try {
      const result = await exec(process.execPath, args, { env: { ...env, ...overrides }, timeout: 10_000 });
      return { ...result, status: 0 };
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      return { status: failure.code, stdout: failure.stdout, stderr: failure.stderr };
    }
  }
  const command = (args: string[], overrides?: NodeJS.ProcessEnv) => run(['scripts/release-artifacts.mjs', ...args], overrides);
  const expectPass = async (operation: ReturnType<typeof run>) => {
    const result = await operation;
    expect(result.status, result.stderr).toBe(0);
    return result;
  };
  async function prepare(isDryRun = false) {
    env.DRY_RUN = String(isDryRun);
    await expectPass(command(['source', candidate]));
    await expectPass(command(['pack', candidate, bundle]));
    const sealed = await expectPass(command(['seal', bundle]));
    env.PREFLIGHT_ATTEMPT = '1';
    env.PREFLIGHT_SHA512 = sealed.stdout.split('\n').find(line => line.startsWith('sha512='))?.slice(7);
    return readJson(join(bundle, 'preflight.json'));
  }
  async function publish() {
    const uploaded = await expectPass(command(['publish', bundle, outcomes]));
    env.OUTCOMES_SHA512 = uploaded.stdout.trim().slice(7);
  }
  async function promote({ failedHost = false } = {}) {
    writeFileSync(evidence, JSON.stringify({
      status: 'passed',
      candidate: { cliVersion: '3.12.0', packages: { codex: '0.2.1', openclaw: '0.3.0', claude: '0.4.0', gemini: '0.5.0' } },
      hosts: ['codex', 'openclaw', 'claude', 'gemini'].map(name => ({
        name, status: failedHost && name === 'gemini' ? 'failed' : 'passed',
        readonly: { tool: 'device_history', mode: 'raw', resultShape: 'devices', deviceCount: 0 },
      })),
    }));
    const context = ['--outcomes', join(outcomes, 'release-candidate-outcomes.json'), '--gates', gates];
    const gate = await run(['scripts/release-candidate.mjs', 'create-gates', ...context, '--host-evidence', evidence]);
    if (gate.status !== 0) return gate;
    return run(['scripts/release-candidate.mjs', 'promote', ...context]);
  }
  const close = async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  };
  return { revision, candidate, bundle, outcomes, env, writes, updateNpm, command, run, prepare, publish, promote,
    close, expectPass, setTag: (sha: string) => { tagged = sha; } };
}

describe('candidate publication workflow', () => {
  const release = parse(readFileSync('.github/workflows/publish.yml', 'utf8'));
  const smoke = parse(readFileSync('.github/workflows/npm-published-smoke.yml', 'utf8'));

  it('gates writes on successful main preflight, exact npm checks and an explicit promotion result', () => {
    expect(Object.keys(release.on)).toEqual(['workflow_dispatch']);
    expect(release.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(release.jobs.preflight.permissions).toEqual({ contents: 'read' });
    expect(release.jobs.preflight.if).toContain("github.ref == 'refs/heads/main'");
    expect(release.jobs.bind_tag.needs).toEqual(['preflight']);
    expect(release.jobs.bind_tag.if).toContain("needs.preflight.result == 'success'");
    expect(release.jobs.bind_tag.if).toContain('inputs.dry_run == false');
    expect(release.jobs.publish.needs).toEqual(['preflight', 'bind_tag']);
    expect(release.jobs.published_smoke.needs).toEqual(['preflight', 'publish']);
    expect(release.jobs.github_release.needs).toEqual(['preflight', 'publish', 'published_smoke']);
    expect(release.jobs.github_release.if).toContain("needs.published_smoke.outputs.promoted == 'true'");
    expect(Object.keys(smoke.on)).toEqual(['workflow_call', 'workflow_dispatch']);
    expect(smoke.jobs.promote.needs).toEqual(['source', 'smoke', 'required-hosts']);
    expect(smoke.jobs.promote.if).toBe('inputs.verified_release == true');
    expect(smoke.jobs.source.if).toContain('/.github/workflows/publish.yml@refs/heads/main');
    expect(smoke.jobs.manual_smoke.if).toContain('!inputs.verified_release');
    expect(smoke.jobs.manual_smoke.steps.some((step: { env?: object }) => step.env && 'NODE_AUTH_TOKEN' in step.env)).toBe(false);
  });

  it.each([
    'npm ci', 'npm run lint:md', 'npm run verify:release-gate', 'npm test', 'smoke-release-host.mjs',
  ])('requires %s to pass before an artifact can be sealed', command => {
    const steps: { run?: string; if?: string; 'continue-on-error'?: boolean; id?: string }[] = release.jobs.preflight.steps;
    const step = steps.find(item => item.run?.includes(command));
    expect(step?.run).toContain(command);
    expect(step?.['continue-on-error']).toBeUndefined();
    expect(step?.if).toBeUndefined();
    expect(steps.indexOf(step!)).toBeLessThan(steps.findIndex(item => item.id === 'seal'));
    expect(steps.find(item => item.id === 'bundle')?.if).toBeUndefined();
  });

  it('rejects dispatch ref, SHA, manifest version and tag conflicts without writes', async () => withRelease(async f => {
    for (const change of [
      { GITHUB_REF: 'refs/heads/other' },
      { EXPECTED_SHA: 'a'.repeat(40) },
      { RELEASE_TAG: 'v3.12.1' },
    ]) {
      const result = await f.command(['source', f.candidate], change);
      expect(result.status).not.toBe(0);
    }
    f.setTag('b'.repeat(40));
    expect((await f.command(['source', f.candidate])).stderr).toContain('does not match');
    expect(f.writes()).toEqual([]);
  }));

  it('rejects missing or modified preflight evidence and keeps dry-run read-only', async () => withRelease(async f => {
    expect((await f.command(['bind-tag', f.bundle])).status).not.toBe(0);
    const manifest = await f.prepare(true);
    expect((await f.command(['bind-tag', f.bundle])).stderr).toContain('formal preflight');
    expect((await f.command(['publish', f.bundle, f.outcomes])).stderr).toContain('formal preflight');
    writeFileSync(join(f.bundle, manifest.packages[0].file), 'modified bytes');
    expect((await f.command(['bind-tag', f.bundle])).stderr).toContain('SHA-512 mismatch');
    expect((await f.command(['bind-tag', f.bundle], { GITHUB_RUN_ID: '5678' })).stderr).toContain('identity');
    expect(f.writes()).toEqual([]);
  }));

  it.each([false, true])('uploads the five-package bundle selectively and opens the release last (array metadata: %s)', async viewArrays => withRelease(async f => {
    f.updateNpm(state => { state.viewArrays = viewArrays; });
    const manifest = await f.prepare();
    expect(manifest.packages.map((item: { version: string }) => item.version)).toEqual(fixturePackages.map(([, , version]) => version));
    await f.expectPass(f.command(['bind-tag', f.bundle]));
    await f.publish();
    expect(f.writes()).toEqual([
      { type: 'tag', ref: 'refs/tags/v3.12.0', sha: f.revision },
      ...manifest.packages.slice(0, 2).map((item: { name: string; version: string; file: string; sha512: string }) => ({
        type: 'publish', spec: item.name + '@' + item.version, file: join(f.bundle, item.file),
        integrity: 'sha512-' + Buffer.from(item.sha512, 'hex').toString('base64'), tag: 'next',
      })),
    ]);
    await f.expectPass(f.command(['verify-publication', f.bundle, f.outcomes]));
    expect((await f.command(['github-release', f.bundle, f.outcomes])).stderr).toContain('latest');
    await f.expectPass(f.promote());
    await f.expectPass(f.command(['github-release', f.bundle, f.outcomes]));
    await f.expectPass(f.command(['github-release', f.bundle, f.outcomes]));
    expect(f.writes().map((write: { type: string }) => write.type)).toEqual(['tag', 'publish', 'publish', 'promote', 'promote', 'release']);
    expect(f.writes().at(-1)).toMatchObject({ name: 'v3.12.0', body: expect.stringContaining('Breaking') });
  }));

  it('records partial upload and resumes the original artifact instead of probing it as already published', async () => withRelease(async f => {
    await f.prepare();
    await f.expectPass(f.command(['bind-tag', f.bundle]));
    f.updateNpm(state => { state.failPublish = newPlugin; });
    expect((await f.command(['publish', f.bundle, f.outcomes])).stderr).toContain('simulated upload failure');
    const partial = readJson(join(f.outcomes, 'release-candidate-outcomes.json'));
    expect(partial.packages.map((item: { outcome: string }) => item.outcome)).toEqual(['published', 'failed', 'failed', 'failed', 'failed']);
    expect((await f.command(['verify-publication', f.bundle, f.outcomes])).status).not.toBe(0);
    expect((await f.command(['pack', f.candidate, f.bundle + '-retry'])).stderr).toContain('original release run');
    f.updateNpm(state => { delete state.failPublish; });
    f.env.GITHUB_RUN_ATTEMPT = '2';
    await f.publish();
    expect(f.writes().filter((write: { spec?: string }) => write.spec === rootSpec)).toHaveLength(1);
    expect(readJson(join(f.outcomes, 'release-candidate-outcomes.json')).packages[0].outcome).toBe('published');
  }));

  it('blocks tarball unavailability, registry integrity conflict and failed required host evidence', async () => withRelease(async f => {
    const manifest = await f.prepare();
    await f.expectPass(f.command(['bind-tag', f.bundle]));
    await f.publish();
    const download = () => f.run([
      '--input-type=module', '-e',
      'import { downloadVerified } from ' + JSON.stringify(ensureModulePath()) +
        '; await downloadVerified(' + JSON.stringify(manifest.packages[0]) + ', ' + JSON.stringify(f.outcomes) + ', 1);',
    ]);
    f.updateNpm(state => { state.unavailable = rootSpec; });
    expect((await download()).stderr).toContain('tarball not downloadable');
    f.updateNpm(state => {
      delete state.unavailable;
      state.registry[rootSpec].integrity = sri('replacement');
    });
    expect((await download()).stderr).toContain('Registry integrity mismatch');
    expect((await f.promote({ failedHost: true })).stderr).toContain('passed gemini host');
    expect(f.writes().map((write: { type: string }) => write.type)).toEqual(['tag', 'publish', 'publish']);
  }));
});

function ensureModulePath() {
  return 'file://' + resolve('scripts/release-artifacts.mjs');
}
