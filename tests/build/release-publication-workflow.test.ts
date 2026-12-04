import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const release = parse(readFileSync('.github/workflows/publish.yml', 'utf8'));
const smoke = parse(readFileSync('.github/workflows/npm-published-smoke.yml', 'utf8'));
const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const contractStep = release.jobs.preflight.steps.find((step: { name?: string }) => step.name === 'Run candidate interface contracts');

async function withRelease(
  test: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
  versions?: Record<string, string>,
) {
  const fixture = await createFixture(versions);
  try { await test(fixture); }
  finally { await fixture.close(); }
}

async function createFixture(versions: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'switchbot release fixture-'));
  const candidate = join(directory, 'candidate');
  const bundle = join(directory, 'preflight');
  const outcomes = join(directory, 'outcomes');
  const npmState = join(directory, 'registry.json');
  const gates = join(outcomes, 'gates.json');
  const evidence = join(directory, 'hosts.json');
  const output = join(directory, 'github-output');
  const report = join(directory, 'release-promotion.json');
  const writes = () => readJson(npmState).writes;
  const updateNpm = (update: (state: ReturnType<typeof readJson>) => void) => {
    const state = readJson(npmState);
    update(state);
    writeFileSync(npmState, JSON.stringify(state));
  };
  const packageRecords = fixturePackages.map(([name, relative, stableVersion]) => {
    const version = versions[name] ?? stableVersion;
    const file = join(candidate, relative, 'package.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ name, version }));
    const bytes = JSON.stringify({ name, version, fixture: true });
    return [relative, { name, version, bytes, integrity: sri(bytes) }] as const;
  });
  const rootVersion = packageRecords[0][1].version;
  const releaseTag = 'v' + rootVersion;
  writeFileSync(join(candidate, 'package-lock.json'), JSON.stringify({
    name: '@switchbot/openapi-cli', version: rootVersion, packages: Object.fromEntries(packageRecords),
  }));
  writeFileSync(join(candidate, 'CHANGELOG.md'), [
    '# Changelog', '', `## [${rootVersion}] - 2026-12-04`, '', '### Changed (BREAKING)', '',
    '- MCP inventory now omits unset cloud-service flags.', '  Clients must accept an absent flag.',
    '', '### Fixed', '', '- Relay Switch 1 sends a single mode parameter.',
    '', '## [3.11.1]', '', '### Fixed', '', '- Older change.', '',
  ].join('\n'));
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
  let githubReleaseState: { tag_name: string; prerelease: boolean; draft: boolean } | null = null;
  const artifacts: { metadata: Record<string, unknown>; bytes: Buffer }[] = [];
  function archive(id: number, name: string, directoryToZip: string, revisionForArtifact = revision) {
    const file = join(directory, id + '.zip');
    execFileSync('python3', ['-m', 'zipfile', '-c', file, ...readdirSync(directoryToZip)], { cwd: directoryToZip });
    const bytes = readFileSync(file);
    const metadata = {
      id, name, expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      workflow_run: { id: 1234, head_branch: 'main', head_sha: revisionForArtifact },
    };
    artifacts.push({ metadata, bytes });
    return metadata;
  }
  const server = createServer(async (req, res) => {
    const route = req.url?.split('?', 1)[0].replace('/repos/example/switchbot/', '');
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    const zip = /^(?:actions\/artifacts\/|\/download\/)(\d+)(?:\/zip)?$/.exec(route ?? '');
    const artifact = zip && artifacts.find(item => item.metadata.id === Number(zip[1]));
    if (route === 'actions/runs/1234/artifacts') {
      res.end(JSON.stringify({ artifacts: artifacts.map(item => item.metadata), total_count: artifacts.length }));
    } else if (artifact && route?.startsWith('actions/')) {
      res.writeHead(302, {
        'Content-Type': 'text/plain', Location: 'http://' + req.headers.host + '/download/' + artifact.metadata.id,
      }).end();
    } else if (artifact) {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': artifact.bytes.length }).end(artifact.bytes);
    } else if (route === 'git/ref/tags/' + releaseTag && tagged) {
      res.end(JSON.stringify({ ref: 'refs/tags/' + releaseTag, object: { type: 'commit', sha: tagged } }));
    } else if (route === 'git/refs' && req.method === 'POST') {
      const data = JSON.parse(body);
      updateNpm(state => state.writes.push({ type: 'tag', ...data }));
      tagged = data.sha;
      res.writeHead(201).end('{}');
    } else if (route === 'releases/tags/' + releaseTag && githubReleaseState) {
      res.end(JSON.stringify(githubReleaseState));
    } else if (route === 'releases' && req.method === 'POST') {
      githubReleaseState = JSON.parse(body);
      updateNpm(state => state.writes.push({ type: 'release', ...githubReleaseState }));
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
    NODE_AUTH_TOKEN: 'fixture', DRY_RUN: 'false', RELEASE_TAG: releaseTag, EXPECTED_SHA: revision,
    GITHUB_SHA: revision, GITHUB_WORKFLOW_SHA: revision, GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '1',
  };
  async function run(args: string[], overrides: NodeJS.ProcessEnv = {}, bin = process.execPath) {
    try {
      const result = await exec(bin, args, { env: { ...env, ...overrides }, timeout: 10_000 });
      return { ...result, status: 0 };
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      return { status: failure.code, stdout: failure.stdout, stderr: failure.stderr };
    }
  }
  const command = (args: string[], overrides?: NodeJS.ProcessEnv) => run(['scripts/release-artifacts.mjs', ...args], overrides);
  const runContracts = (overrides?: NodeJS.ProcessEnv) => exec('bash', ['-e', '-o', 'pipefail', '-c', contractStep.run], {
    cwd: candidate,
    env: { ...env, PATH: process.env.PATH, ...overrides },
  });
  const expectPass = async (operation: ReturnType<typeof run>) => {
    const result = await operation;
    expect(result.status, result.stdout + '\n' + result.stderr).toBe(0);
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
    writeFileSync(output, '');
    rmSync(report, { force: true });
    const verify = smoke.jobs.promote.steps.find((step: { run?: string }) => step.run?.includes('--verify-registry'));
    const runStep = (script: string) => run(['-ec', script], { RUNNER_TEMP: directory, GITHUB_OUTPUT: output }, 'bash');
    const verified = await runStep(verify.run);
    if (verified.status !== 0) return verified;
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
    return runStep(smoke.jobs.promote.steps.find((step: { id?: string }) => step.id === 'promote').run);
  }
  const promotionOutput = () => readFileSync(output, 'utf8');
  async function releaseAfterPromotion(promotion: Awaited<ReturnType<typeof promote>>) {
    // Model Actions' implicit success() and the explicit job condition.
    expect(release.jobs.github_release.if).toBe("inputs.dry_run == false && needs.published_smoke.outputs.promoted == 'true'");
    if (env.DRY_RUN !== 'false' || promotion.status !== 0 || promotionOutput() !== 'promoted=true\n') return 'skipped';
    await expectPass(command(['github-release', bundle, outcomes]));
    return 'success';
  }
  const close = async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      // Node 18 can wait for idle fetch keep-alive sockets during shutdown.
      server.closeIdleConnections?.();
    });
    rmSync(directory, { recursive: true, force: true });
  };
  return { directory, revision, candidate, bundle, outcomes, env, writes, updateNpm, command, run, runContracts, prepare, publish, promote,
    archive, git, close, expectPass, readReport: () => readJson(report), promotionOutput, releaseAfterPromotion,
    setTag: (sha: string) => { tagged = sha; } };
}

function installContractFixture(candidate: string, testCode?: string) {
  const manifest = join(candidate, 'package.json');
  writeFileSync(manifest, JSON.stringify({
    ...readJson(manifest),
    scripts: { 'test:interface-contracts': 'node scripts/test-interface-contracts.mjs' },
  }));
  mkdirSync(join(candidate, 'scripts'));
  copyFileSync('scripts/test-interface-contracts.mjs', join(candidate, 'scripts/test-interface-contracts.mjs'));
  symlinkSync(resolve('node_modules'), join(candidate, 'node_modules'), 'junction');
  writeFileSync(join(candidate, 'vitest.config.mjs'), 'export default { test: { minWorkers: 1, maxWorkers: 1 } };');
  mkdirSync(join(candidate, 'tests/contracts'), { recursive: true });
  writeFileSync(join(candidate, 'tests/contracts/required-cases.json'), JSON.stringify({
    'tests/contracts/fixture.test.ts': ['required fixture contract'],
  }));
  if (testCode) {
    writeFileSync(join(candidate, 'tests/contracts/fixture.test.ts'), "import { expect, it } from 'vitest';\n" + testCode + '\n');
  }
}

describe('candidate publication workflow', () => {
  it('schedules the read-only Interface contracts check for all main pushes and pull requests', () => {
    expect(ci.on.push).toEqual({ branches: ['main'] });
    expect(ci.on.pull_request).toEqual({ branches: ['main'] });
    expect(ci.jobs['interface-contracts']).toMatchObject({
      name: 'Interface contracts',
      permissions: { contents: 'read' },
      steps: [
        { uses: 'actions/checkout@v4', with: { 'persist-credentials': false } },
        { uses: 'actions/setup-node@v4', with: { 'node-version': '20.x' } },
        { run: 'npm ci' },
        { run: 'npm run test:interface-contracts' },
      ],
    });
    const order = release.jobs.preflight.steps.map((step: { name?: string }) => step.name);
    expect(order.indexOf('Run candidate interface contracts')).toBeGreaterThan(order.indexOf('Verify dispatch and immutable candidate identity'));
    expect(contractStep['working-directory']).toBe('candidate');
    expect(contractStep.if).toBeUndefined();
    expect(contractStep['continue-on-error']).toBeUndefined();
  });

  it('gates writes on successful main preflight, exact npm checks and an explicit promotion result', () => {
    expect(Object.keys(release.on)).toEqual(['workflow_dispatch']);
    expect(release.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(release.jobs.preflight.permissions).toEqual({ contents: 'read' });
    expect(release.jobs.preflight.if).toContain("github.ref == 'refs/heads/main'");
    expect(release.jobs.verify_preflight.needs).toEqual(['preflight']);
    expect(release.jobs.verify_preflight.permissions).toEqual({ contents: 'read' });
    expect(release.jobs.bind_tag.needs).toEqual(['preflight', 'verify_preflight']);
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

  it('flattens all immutable-ID downloads in both release workflows', () => {
    const jobs = [...Object.values(release.jobs), ...Object.values(smoke.jobs)] as {
      steps?: { uses?: string; with?: Record<string, unknown> }[];
    }[];
    const downloads = jobs.flatMap(job => job.steps ?? [])
      .filter(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(downloads).toHaveLength(14);
    for (const step of downloads) {
      expect(step.with).toMatchObject({ 'artifact-ids': expect.any(String), 'merge-multiple': true });
      expect(step.with).not.toHaveProperty('name');
    }
  });

  it('downloads a real ZIP by ID into the read-only workflow path and verifies its sealed bytes', async () => withRelease(async f => {
    const manifest = await f.prepare(true);
    const steps = release.jobs.verify_preflight.steps;
    const download = steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/download-artifact@'));
    const check = steps.find((step: { run?: string }) => step.run?.includes('verify-preflight'));
    const artifact = f.archive(101, 'release-preflight-1', f.bundle);
    const runner = join(f.directory, 'runner');
    const target = download.with.path.replace('${{ runner.temp }}', runner);
    const action = process.env.SWITCHBOT_TEST_DOWNLOAD_ACTION;
    if (action) {
      await f.expectPass(f.run([action], {
        'INPUT_ARTIFACT-IDS': String(artifact.id), 'INPUT_PATH': target,
        'INPUT_MERGE-MULTIPLE': String(download.with['merge-multiple']),
        'INPUT_GITHUB-TOKEN': 'read-only-fixture', INPUT_REPOSITORY: 'example/switchbot', 'INPUT_RUN-ID': '1234',
      }));
    } else {
      const response = await fetch(f.env.GITHUB_API_URL + '/repos/example/switchbot/actions/artifacts/' + artifact.id + '/zip');
      expect(response.ok).toBe(true);
      const archive = join(f.directory, 'downloaded.zip');
      writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
      // download-artifact v4 nests ID downloads unless merge-multiple is enabled.
      const extraction = download.with['merge-multiple'] ? target : join(target, artifact.name);
      mkdirSync(extraction, { recursive: true });
      execFileSync('python3', ['-m', 'zipfile', '-e', archive, extraction]);
    }
    const env = { ...f.env, RUNNER_TEMP: runner };
    await exec('bash', ['-ec', check.run], { env });
    writeFileSync(join(target, manifest.packages[0].file), 'tampered download');
    await expect(exec('bash', ['-ec', check.run], { env })).rejects.toMatchObject({
      stderr: expect.stringContaining('SHA-512 mismatch'),
    });
    expect(f.writes()).toEqual([]);
  }));

  it.each([
    'npm ci', 'npm run lint:md', 'npm run test:interface-contracts', 'npm run verify:release-gate', 'npm test', 'smoke-release-host.mjs',
  ])('requires %s to pass before an artifact can be sealed', command => {
    const steps: { run?: string; if?: string; 'continue-on-error'?: boolean; id?: string }[] = release.jobs.preflight.steps;
    const step = steps.find(item => item.run?.includes(command));
    expect(step?.run).toContain(command);
    expect(step?.['continue-on-error']).toBeUndefined();
    expect(step?.if).toBeUndefined();
    expect(steps.indexOf(step!)).toBeLessThan(steps.findIndex(item => item.id === 'seal'));
    expect(steps.find(item => item.id === 'bundle')?.if).toBeUndefined();
  });

  it.each([
    ['failure'],
    ['cancelled'],
    ['skipped'],
    ['contract failure', "it('required fixture contract', () => expect(false).toBe(true));", 'expected false to be true'],
    ['required contract makes no assertions', "it('required fixture contract', () => {});", 'expected any number of assertion, but got none'],
    ['contract script missing', undefined, 'Missing script: "test:interface-contracts"'],
    ['contract suite empty', undefined, 'No test files found'],
    ['required contract skipped', "it.skip('required fixture contract', () => expect(true).toBe(true)); it('another', () => expect(true).toBe(true));", 'Required tests did not pass'],
  ] as const)('observes zero public writes when preflight is %s', async (outcome, testCode, failure) => withRelease(async f => {
    // A valid artifact is present so an accidentally scheduled write is observable.
    await f.prepare();
    if (outcome === 'failure') {
      f.updateNpm(state => { state.failTest = true; });
      const step = release.jobs.preflight.steps.find((item: { run?: string }) => item.run === 'npm test');
      await expect(exec('bash', ['-ec', step.run], { env: f.env, cwd: f.candidate })).rejects.toMatchObject({
        stderr: expect.stringContaining('simulated preflight test failure'),
      });
    }
    if (failure) {
      if (outcome !== 'contract script missing') installContractFixture(f.candidate, testCode);
      await expect(f.runContracts()).rejects.toMatchObject({ stderr: expect.stringContaining(failure) });
    }
    const results = new Map<string, string>([['preflight', failure ? 'failure' : outcome]]);
    const runJob = async (name: string, job: { needs: string[]; if?: string }, run: () => Promise<unknown>) => {
      // Actions applies success() to jobs without an overriding status function.
      expect(job.if ?? '').not.toMatch(/\b(?:always|failure|cancelled)\s*\(/);
      if (job.needs.every(need => results.get(need) === 'success')) {
        await run();
        results.set(name, 'success');
      } else results.set(name, 'skipped');
    };
    await runJob('verify_preflight', release.jobs.verify_preflight,
      () => f.expectPass(f.command(['verify-preflight', f.bundle])));
    await runJob('bind_tag', release.jobs.bind_tag,
      () => f.expectPass(f.command(['bind-tag', f.bundle])));
    await runJob('publish', release.jobs.publish, f.publish);
    await runJob('published_smoke', release.jobs.published_smoke, async () => f.expectPass(f.promote()));
    await runJob('github_release', release.jobs.github_release,
      () => f.expectPass(f.command(['github-release', f.bundle, f.outcomes])));
    expect(['bind_tag', 'publish', 'published_smoke', 'github_release'].map(name => results.get(name)))
      .toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
    expect(f.writes()).toEqual([]);
  }));

  it('runs the candidate contract suite in formal preflight', async () => withRelease(async f => {
    await f.expectPass(f.command(['source', f.candidate]));
    installContractFixture(f.candidate, "it('required fixture contract', () => expect(true).toBe(true));");
    const result = await f.runContracts();
    expect(result.stdout).toContain('Verified all 1 required interface contracts.');
    expect(f.writes()).toEqual([]);
  }));

  it.each([
    ['@switchbot/codex-plugin', {}, 'Invalid CLI peer dependency'],
    ['@switchbot/codex-plugin', { peer: '' }, 'Invalid CLI peer dependency'],
    ['@switchbot/codex-plugin', { peer: 'workspace:^' }, 'Invalid CLI peer dependency'],
    ['@switchbot/openapi-cli', { failHelp: true }, '--help failed'],
    ['@switchbot/openapi-cli', { missingCommandMeta: true }, 'missing command metadata'],
    ['@switchbot/codex-plugin', { peer: '>=3.9.0' }, ''],
    ['@switchbot/openapi-cli', {}, ''],
  ])('runs manual smoke with the required read-only checks for %s %j', async (name, payload, message) => withRelease(async f => {
    f.updateNpm(state => { state.manualSmoke = payload; });
    const step = smoke.jobs.manual_smoke.steps.find((item: { run?: string }) => item.run?.includes('--installed-project'));
    const env = { ...f.env, NODE_AUTH_TOKEN: '', PACKAGE: name, INPUT_PACKAGE: name, INPUT_VERSION: '3.12.0',
      VERSION_PATH: fixturePackages.find(([packageName]) => packageName === name)![1] + '/package.json' };
    if (name === '@switchbot/openapi-cli') env.VERSION_PATH = 'package.json';
    const command = exec('bash', ['-e', '-o', 'pipefail', '-c', step.run], { env });
    if (message) await expect(command).rejects.toMatchObject({ stderr: expect.stringContaining(message) });
    else await command;
    expect(f.writes()).toEqual([]);
  }));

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

  it('allows old tags for dry run and rejects formal publication from a newer dispatch SHA', async () => withRelease(async f => {
    await f.prepare();
    f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'New main');
    const main = f.git('rev-parse', 'HEAD');
    f.git('checkout', '--detach', f.revision);
    f.setTag(f.revision);
    const env = { GITHUB_SHA: main, GITHUB_WORKFLOW_SHA: main };
    expect((await f.command(['source', f.candidate], env)).stderr).toContain('dispatch commit for npm provenance');
    expect((await f.command(['bind-tag', f.bundle], env)).stderr).toContain('dispatch commit for npm provenance');
    expect((await f.command(['publish', f.bundle, f.outcomes], env)).stderr).toContain('dispatch commit for npm provenance');
    await f.expectPass(f.command(['source', f.candidate], { ...env, DRY_RUN: 'true' }));
    const historical = await f.runContracts({ ...env, DRY_RUN: 'true' });
    expect(historical.stdout).toContain('Historical tag rehearsal');
    expect(historical.stdout).toContain('Full candidate tests still run');
    await expect(f.runContracts({ DRY_RUN: 'true' })).rejects.toMatchObject({
      stderr: expect.stringContaining('Missing script: "test:interface-contracts"'),
    });
    expect(f.writes()).toEqual([]);
  }));

  it.each([
    ['@switchbot/openapi-cli', '3.12.0-beta.1', 'source'],
    ['@switchbot/openapi-cli', '3.11.1-beta.1', 'source'],
    ['@switchbot/openapi-cli', '3.12.0-rc.1', 'source'],
    ['@switchbot/codex-plugin', '0.2.1-beta.1', 'pack'],
    ['@switchbot/codex-plugin', '0.2.1-rc.1', 'pack'],
  ] as const)('blocks formal preflight of %s@%s at %s and rejects its sealed upload record', (name, version, stage) => withRelease(async f => {
    const source = () => f.command(['source', f.candidate]);
    const pack = () => f.command(['pack', f.candidate, f.bundle + '-formal']);
    if (stage === 'pack') await f.expectPass(source());
    const rejected = await (stage === 'source' ? source() : pack());
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain(`Formal preflight requires a stable version: ${name}@${version}`);
    const manifest = await f.prepare(true);
    const path = join(f.bundle, 'preflight.json');
    const formalBundle = JSON.stringify({ ...manifest, dryRun: false });
    writeFileSync(path, formalBundle);
    f.env.DRY_RUN = 'false';
    f.env.PREFLIGHT_SHA512 = digest(formalBundle);
    for (const command of ['verify-preflight', 'bind-tag', 'publish', 'github-release']) {
      const result = await f.command([command, f.bundle, f.outcomes]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Formal publication requires a stable version: ${name}@${version}`);
    }
    expect(f.writes()).toEqual([]);
  }, { [name]: version }));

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
    expect(f.promotionOutput()).toBe('promoted=true\n');
    await f.expectPass(f.command(['github-release', f.bundle, f.outcomes]));
    await f.expectPass(f.command(['github-release', f.bundle, f.outcomes]));
    expect(f.writes().map((write: { type: string }) => write.type)).toEqual(['tag', 'publish', 'publish', 'promote', 'promote', 'release']);
    expect(f.writes().at(-1)).toMatchObject({
      name: 'v3.12.0',
      body: 'Relay Switch 1 sends a single mode parameter.\n\n**Breaking:** MCP inventory now omits unset cloud-service flags.\n\n'
        + 'Full notes: [CHANGELOG.md](https://github.com/example/switchbot/blob/' + f.revision + '/CHANGELOG.md#3120---2026-12-04)',
    });
  }));

  it.each([
    ['rejected', 'pending', '0.2.0', 'simulated promotion failure', 1],
    ['accepted-with-error', 'confirmed', '0.2.1', 'simulated promotion failure', 0],
    ['unreadable', 'unknown', '0.2.0', 'Could not read current dist-tags', 0],
    ['stale-readback', 'pending', '0.2.0', 'npm latest did not reach', 1],
  ] as const)('reports %s promotion and only completes the original run after confirmation', (mode, status, observedLatest, message, retryWrites) => withRelease(async f => {
    const manifest = await f.prepare();
    await f.expectPass(f.command(['bind-tag', f.bundle]));
    await f.publish();
    const candidate = { source: manifest.source, runId: manifest.runId, preflight: f.env.PREFLIGHT_SHA512 };
    const outcomeDigest = f.env.OUTCOMES_SHA512;
    f.updateNpm(state => {
      state.tags['@switchbot/codex-plugin'].latest = '0.2.0';
      state.promotionFailure = { spec: newPlugin, mode };
    });
    const failed = await f.promote();
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(message);
    expect(failed.stderr).toContain('Promotion report:');
    expect(f.promotionOutput()).toBe('');
    expect(await f.releaseAfterPromotion(failed)).toBe('skipped');
    expect(f.readReport()).toMatchObject({
      ...candidate, attempt: '1', status: 'failed', reason: expect.stringContaining(message),
      packages: [
        { name: '@switchbot/openapi-cli', version: '3.12.0', status: 'confirmed', observedLatest: '3.12.0', sha512: manifest.packages[0].sha512 },
        { name: '@switchbot/codex-plugin', version: '0.2.1', status, observedLatest, sha512: manifest.packages[1].sha512 },
      ],
    });
    const beforeRetry = f.writes();
    expect(beforeRetry.map((write: { type: string }) => write.type)).toEqual(['tag', 'publish', 'publish', 'promote', 'promote']);
    if (status === 'pending') {
      expect((await f.command(['github-release', f.bundle, f.outcomes])).stderr)
        .toContain(`npm latest does not match the release candidate ${newPlugin}`);
      expect(f.writes()).toEqual(beforeRetry);
    }

    f.updateNpm(state => { delete state.promotionFailure; delete state.unreadableTags; });
    f.env.GITHUB_RUN_ATTEMPT = '2';
    const recovered = await f.expectPass(f.promote());
    expect(f.promotionOutput()).toBe('promoted=true\n');
    expect(f.env.OUTCOMES_SHA512).toBe(outcomeDigest);
    expect(f.readReport()).toMatchObject({
      ...candidate, attempt: '2', status: 'complete',
      packages: [{ status: 'confirmed', sha512: manifest.packages[0].sha512 },
        { status: 'confirmed', sha512: manifest.packages[1].sha512 }],
    });
    expect(f.writes().slice(beforeRetry.length)).toEqual(
      retryWrites ? [{ type: 'promote', spec: newPlugin, tag: 'latest' }] : [],
    );
    expect(await f.releaseAfterPromotion(recovered)).toBe('success');
    expect(f.writes().at(-1)).toMatchObject({ type: 'release' });
  }));

  it('blocks a promotion retry on conflicting registry bytes or a newer plugin latest', async () => withRelease(async f => {
    const manifest = await f.prepare();
    await f.expectPass(f.command(['bind-tag', f.bundle]));
    await f.publish();
    f.updateNpm(state => { state.promotionFailure = { spec: newPlugin, mode: 'rejected' }; });
    expect((await f.promote()).status).toBe(1);
    const writes = f.writes();
    f.env.GITHUB_RUN_ATTEMPT = '2';
    f.updateNpm(state => {
      delete state.promotionFailure;
      state.registry[newPlugin].integrity = sri('unrelated bytes');
    });
    expect((await f.promote()).stderr).toContain(`Registry integrity mismatch for ${newPlugin}`);
    expect(f.promotionOutput()).toBe('');
    expect(f.writes()).toEqual(writes);
    const report = {
      status: 'failed', stage: 'registry-verification', attempt: '2',
      source: manifest.source, runId: manifest.runId, preflight: f.env.PREFLIGHT_SHA512,
      packages: manifest.packages.slice(0, 2).map(({ name, version, sha512 }: Record<string, string>) => ({
        name, version, sha512, status: 'unknown',
      })),
    };
    expect(f.readReport()).toMatchObject({ ...report, reason: `Registry integrity mismatch for ${newPlugin}` });
    f.updateNpm(state => { delete state.registry[newPlugin]; });
    expect((await f.promote()).stderr).toContain(`Registry metadata unavailable for ${newPlugin}`);
    expect(f.promotionOutput()).toBe('');
    expect(f.writes()).toEqual(writes);
    expect(f.readReport()).toMatchObject({ ...report, reason: `Registry metadata unavailable for ${newPlugin}` });
    f.updateNpm(state => {
      state.registry[newPlugin] = state.source['@switchbot/codex-plugin'];
      state.tags['@switchbot/codex-plugin'].latest = '0.3.0';
    });
    expect((await f.promote()).stderr).toContain('latest backward from 0.3.0 to 0.2.1');
    expect(f.promotionOutput()).toBe('');
    expect(f.writes()).toEqual(writes);
    expect(f.readReport()).toMatchObject({
      status: 'failed',
      packages: [{ status: 'confirmed' }, { status: 'pending', observedLatest: '0.3.0' }],
    });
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
    f.archive(102, 'release-candidate-outcomes-1', f.outcomes);
    f.updateNpm(state => { delete state.failPublish; });
    f.env.GITHUB_RUN_ATTEMPT = '2';
    await f.publish();
    expect(f.writes().filter((write: { spec?: string }) => write.spec === rootSpec)).toHaveLength(1);
    expect(readJson(join(f.outcomes, 'release-candidate-outcomes.json')).packages[0].outcome).toBe('published');
    expect(readJson(join(f.outcomes, 'release-candidate-outcomes.json')).packages[0].uploadedAttempt).toBe(1);
  }));

  it('rejects same-byte registry packages without a receipt from the original attempt', async () => withRelease(async f => {
    await f.prepare();
    f.setTag(f.revision);
    f.updateNpm(state => { state.registry[rootSpec] = state.source['@switchbot/openapi-cli']; });
    for (const attempt of ['1', '2']) {
      f.env.GITHUB_RUN_ATTEMPT = attempt;
      const result = await f.command(['publish', f.bundle, f.outcomes]);
      expect(result.stderr).toContain('No verified upload receipt from this run');
    }
    expect(f.writes()).toEqual([]);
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
    f.updateNpm(state => { state.registry[rootSpec].integrity = sri(state.registry[rootSpec].bytes); });
    expect((await f.promote({ failedHost: true })).stderr).toContain('passed gemini host');
    expect(f.writes().map((write: { type: string }) => write.type)).toEqual(['tag', 'publish', 'publish']);
  }));
});

function ensureModulePath() {
  return 'file://' + resolve('scripts/release-artifacts.mjs');
}
