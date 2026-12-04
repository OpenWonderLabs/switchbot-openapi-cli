#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubReleaseRequest, requireBoundReleaseTag, resolveReleaseTag } from './resolve-release-source.mjs';

export const CLI = '@switchbot/openapi-cli';
export const PACKAGES = [
  [CLI, ''],
  ['@switchbot/codex-plugin', 'packages/codex-plugin'],
  ['@switchbot/openclaw-skill', 'packages/openclaw-skill'],
  ['@switchbot/claude-code-plugin', 'packages/claude-code-plugin'],
  ['@switchbot/gemini-extension', 'packages/gemini-extension'],
];
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const numberPattern = /^[1-9]\d*$/;
const digestPattern = /^[0-9a-f]{128}$/;
const bundleFile = 'preflight.json';
const outcomesFile = 'release-candidate-outcomes.json';
const registry = 'https://registry.npmjs.org';

function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  const temporary = file + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, file);
}

function requireValue(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function requireStableVersion({ name, version }, stage) {
  // Versions here have already passed versionPattern, which excludes build metadata.
  if (version.includes('-')) throw new Error(`${stage} requires a stable version: ${name}@${version}`);
}

function sourceInput() {
  const tag = process.env.RELEASE_TAG;
  if (typeof tag !== 'string' || tag[0] !== 'v') throw new Error('Invalid RELEASE_TAG');
  requireValue(tag.slice(1), versionPattern, 'RELEASE_TAG');
  return { tag, revision: requireValue(process.env.EXPECTED_SHA, revisionPattern, 'EXPECTED_SHA') };
}

function dryRun() {
  const value = process.env.DRY_RUN;
  if (value !== 'true' && value !== 'false') throw new Error('DRY_RUN must be true or false');
  return value === 'true';
}

function expectedIdentity() {
  return {
    source: sourceInput(),
    runId: requireValue(process.env.GITHUB_RUN_ID, numberPattern, 'GITHUB_RUN_ID'),
    preflightAttempt: requireValue(process.env.PREFLIGHT_ATTEMPT ?? process.env.GITHUB_RUN_ATTEMPT, numberPattern, 'preflight attempt'),
  };
}

function currentAttempt() {
  return Number(requireValue(process.env.GITHUB_RUN_ATTEMPT, numberPattern, 'GITHUB_RUN_ATTEMPT'));
}

function sha512(file) {
  if (!lstatSync(file).isFile()) throw new Error('Expected regular artifact file: ' + file);
  return createHash('sha512').update(readFileSync(file)).digest('hex');
}

function sri(hex) {
  return 'sha512-' + Buffer.from(hex, 'hex').toString('base64');
}

function tarballName(item) {
  return item.name.replace(/^@/, '').replace('/', '-') + '-' + item.version + '.tgz';
}

function verifyTarball(file, digest) {
  if (sha512(file) !== digest) throw new Error('SHA-512 mismatch for ' + file);
}

function verifyManifestDigest(file, digest, name) {
  verifyTarball(file, requireValue(digest, digestPattern, name));
}

export function readBundle(directory, { verifyFiles = true, sealed = true } = {}) {
  const file = path.join(directory, bundleFile);
  if (sealed) verifyManifestDigest(file, process.env.PREFLIGHT_SHA512, 'PREFLIGHT_SHA512');
  const bundle = json(file);
  const expected = expectedIdentity();
  if (bundle.schemaVersion !== 1 || bundle.source?.tag !== expected.source.tag ||
      bundle.source?.revision !== expected.source.revision || bundle.runId !== expected.runId ||
      bundle.preflightAttempt !== expected.preflightAttempt || bundle.dryRun !== dryRun() ||
      typeof bundle.notes?.summary !== 'string' || typeof bundle.notes?.breaking !== 'string' ||
      typeof bundle.notes?.anchor !== 'string' || !/^[\p{L}\p{N}_-]+$/u.test(bundle.notes.anchor) ||
      (!bundle.notes.summary && !bundle.notes.breaking) || !Array.isArray(bundle.packages) ||
      bundle.packages.length !== PACKAGES.length) {
    throw new Error('Preflight identity or package set does not match this release');
  }
  for (const [index, item] of bundle.packages.entries()) {
    if (item?.name !== PACKAGES[index][0] || !versionPattern.test(item.version ?? '') ||
        typeof item.version !== 'string' || item.file !== tarballName(item) ||
        !digestPattern.test(item.sha512 ?? '') || typeof item.sha512 !== 'string' ||
        !['upload', 'existing'].includes(item.disposition)) {
      throw new Error('Invalid package record at index ' + index);
    }
    if (!bundle.dryRun && (index === 0 || item.disposition === 'upload')) requireStableVersion(item, 'Formal publication');
    if (verifyFiles) verifyTarball(path.join(directory, item.file), item.sha512);
  }
  if (bundle.source.tag !== 'v' + bundle.packages[0].version ||
      (!bundle.dryRun && bundle.packages[0].disposition !== 'upload')) {
    throw new Error('Root CLI candidate does not match the release tag or recovery evidence');
  }
  return bundle;
}

function executeNpm(args, cwd = process.cwd()) {
  const result = spawnSync('npm', args, {
    cwd, encoding: 'utf8', timeout: 180_000,
  });
  if (result.error) throw result.error;
  return result;
}

function npm(args, cwd) {
  return executeNpm([...args, '--registry', registry], cwd);
}

function checkedNpm(args, cwd) {
  const result = npm(args, cwd);
  if (result.status !== 0) {
    const error = new Error('npm ' + args[0] + ' failed: ' + (result.stderr || result.stdout).trim());
    error.code = npmErrorCode(result);
    throw error;
  }
  return result.stdout;
}

function npmErrorCode(result) {
  return /\bcode (E[A-Z0-9]+)\b/.exec(result.stderr)?.[1];
}

export function parseNpmView(output) {
  const value = JSON.parse(output);
  // npm 12 wraps even an exact-version result in an array.
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

export function readRegistryView(spec, ...args) {
  // npm can serve cached packuments after a failed request even with --prefer-online.
  const cache = mkdtempSync(path.join(tmpdir(), 'switchbot-npm-view-'));
  try {
    return executeNpm(['view', spec, ...args, '--json', '--cache', cache, '--no-update-notifier',
      '--prefer-online', '--prefer-offline=false', '--offline=false', '--fetch-retries=0']);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

function registryInfo(item) {
  const spec = item.name + '@' + item.version;
  const result = readRegistryView(spec, '--registry', registry);
  if (result.status !== 0) {
    if (npmErrorCode(result) === 'E404') return null;
    throw new Error('Could not check ' + spec + ': ' + result.stderr.trim());
  }
  const info = parseNpmView(result.stdout);
  if (info?.name !== item.name || info.version !== item.version ||
      typeof info.dist?.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(info.dist.integrity)) {
    throw new Error('Invalid registry identity or integrity for ' + spec);
  }
  return info;
}

function assertIntegrity(item, info) {
  if (info?.dist.integrity !== sri(item.sha512)) {
    throw new Error('Registry integrity mismatch for ' + item.name + '@' + item.version);
  }
}

function pack(specArgs, item, directory, cwd) {
  const packed = JSON.parse(checkedNpm([
    'pack', ...specArgs, '--json', '--pack-destination', directory, '--prefer-online', '--fetch-retries=0',
  ], cwd));
  const records = Array.isArray(packed) ? packed : Object.values(packed ?? {});
  const [entry] = records;
  if (records.length !== 1 || entry?.name !== item.name ||
      entry.version !== item.version || entry.filename !== tarballName(item)) {
    throw new Error('npm pack returned an unexpected artifact for ' + item.name + '@' + item.version);
  }
  return path.join(directory, entry.filename);
}

export async function downloadVerified(item, directory, attempts = 24) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const info = registryInfo(item);
    if (info) {
      assertIntegrity(item, info);
      let file;
      try {
        file = pack([item.name + '@' + item.version, '--ignore-scripts'], item, directory);
      } catch (error) {
        if (error.code !== 'E404' || attempt === attempts) throw error;
        console.error('Waiting for tarball ' + item.name + '@' + item.version + ' (' + attempt + '/' + attempts + ')');
      }
      if (file) {
        verifyTarball(file, item.sha512);
        return file;
      }
    }
    if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 10_000));
  }
  throw new Error('Exact verified package is unavailable: ' + item.name + '@' + item.version);
}

function readVersions(candidate) {
  const lock = json(path.join(candidate, 'package-lock.json'));
  return PACKAGES.map(([name, relative]) => {
    const manifest = json(path.join(candidate, relative, 'package.json'));
    const version = requireValue(manifest.version, versionPattern, name + ' version');
    const locked = lock.packages?.[relative];
    if (manifest.name !== name || locked?.name !== name || locked.version !== version ||
        (!relative && (lock.name !== name || lock.version !== version))) {
      throw new Error('Package manifest and lockfile disagree for ' + name);
    }
    return { name, version };
  });
}

async function checkSource(candidate) {
  const source = sourceInput();
  const workflowSha = requireValue(process.env.GITHUB_WORKFLOW_SHA, revisionPattern, 'GITHUB_WORKFLOW_SHA');
  if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_SHA !== workflowSha) {
    throw new Error('Release dispatch must use the trusted workflow on main');
  }
  if (!dryRun() && source.revision !== workflowSha) {
    throw new Error('Formal publication requires the candidate SHA to match the dispatch commit for npm provenance');
  }
  const command = args => execFileSync('git', args, { cwd: candidate, encoding: 'utf8' }).trim();
  if (command(['rev-parse', 'HEAD']) !== source.revision) throw new Error('Checkout does not match expected SHA');
  command(['merge-base', '--is-ancestor', source.revision, workflowSha]);
  const revision = await resolveReleaseTag(source.tag, { allowMissing: true });
  if (revision ? revision !== source.revision : source.revision !== workflowSha) {
    throw new Error('Candidate SHA does not match the existing tag or dispatch commit on main');
  }
  const versions = readVersions(candidate);
  if (source.tag !== 'v' + versions[0].version) throw new Error('Release tag does not match the root CLI manifest');
  if (!dryRun()) requireStableVersion(versions[0], 'Formal preflight');
}

function releaseNotes(candidate, version) {
  const heading = '[' + version + ']';
  const release = readFileSync(path.join(candidate, 'CHANGELOG.md'), 'utf8')
    .split(/^## /m).find(text => text.startsWith(heading));
  if (!release) throw new Error('CHANGELOG.md is missing the candidate version heading ' + heading);
  const [title, ...sections] = release.split(/^### /m);
  const anchor = title.split('\n', 1)[0].trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
  const firstSentence = text => text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z`])/u)[0];
  const bullets = text => Array.from(text.matchAll(/^- ([^\n]+(?:\n[ \t]+[^\n]+)*)/gm), match => firstSentence(match[1]));
  const isBreaking = text => /^Changed \(BREAKING\)\s*$/i.test(text.split('\n', 1)[0]);
  const summary = bullets([title, ...sections.filter(section => !isBreaking(section))].join('\n'))[0] ?? '';
  const breaking = sections.filter(isBreaking).flatMap(bullets).join(' ');
  if (!summary && !breaking) throw new Error('CHANGELOG.md needs release notes for ' + heading);
  if (sections.some(isBreaking) && !breaking) throw new Error('CHANGELOG.md needs a specific breaking change for ' + heading);
  return { summary, breaking, anchor };
}

async function prepare(candidate, directory) {
  const identity = expectedIdentity();
  const isDryRun = dryRun();
  mkdirSync(directory);
  const packages = [];
  for (const [index, item] of readVersions(candidate).entries()) {
    if (index === 0 && !isDryRun) requireStableVersion(item, 'Formal preflight');
    const info = registryInfo(item);
    if (index === 0 && info && !isDryRun) {
      throw new Error('Root CLI version is already published; rerun failed jobs in the original release run with its preflight artifact');
    }
    const disposition = info ? 'existing' : 'upload';
    if (index > 0 && disposition === 'upload' && !isDryRun) requireStableVersion(item, 'Formal preflight');
    const args = info ? [item.name + '@' + item.version, '--ignore-scripts']
      : index === 0 ? ['--workspaces=false'] : ['--workspace', item.name];
    const file = pack(args, item, directory, candidate);
    const record = { ...item, disposition, file: tarballName(item), sha512: sha512(file) };
    if (info) assertIntegrity(record, info);
    packages.push(record);
  }
  writeJson(path.join(directory, bundleFile), {
    schemaVersion: 1, ...identity, dryRun: isDryRun,
    notes: releaseNotes(candidate, identity.source.tag.slice(1)), packages,
  });
}

function seal(directory) {
  const manifest = readBundle(directory, { sealed: false });
  console.log('attempt=' + manifest.preflightAttempt);
  console.log('sha512=' + sha512(path.join(directory, bundleFile)));
}

function requireWritable(manifest) {
  if (manifest.dryRun) throw new Error('Public writes require a formal preflight');
  if (manifest.source.revision !== process.env.GITHUB_SHA) {
    throw new Error('Formal publication requires the candidate SHA to match the dispatch commit for npm provenance');
  }
}

async function bindTag(directory) {
  const bundle = readBundle(directory);
  requireWritable(bundle);
  const { tag, revision } = bundle.source;
  const existing = await resolveReleaseTag(tag, { allowMissing: true });
  if (existing === revision) return;
  if (existing) throw new Error('Existing release tag points to a different commit');
  const result = await githubReleaseRequest('git/refs', {
    method: 'POST', body: { ref: 'refs/tags/' + tag, sha: revision }, expected: [422],
  });
  if (result.status !== 201 && result.status !== 422) throw new Error('Could not create release tag');
  await requireBoundReleaseTag(bundle.source);
}

// Use GitHub's immutable run artifacts to recover successful npm writes.
// Registry bytes alone cannot identify the run that originally uploaded them.
async function priorPublicationReceipts(bundle, attempt) {
  const receipts = new Map();
  if (attempt === 1) return receipts;
  const { data } = await githubReleaseRequest('actions/runs/' + bundle.runId + '/artifacts?per_page=100');
  if (!Array.isArray(data?.artifacts) || data.artifacts.length !== data.total_count) {
    throw new Error('Could not enumerate all previous publication receipts');
  }
  const directory = mkdtempSync(path.join(tmpdir(), 'release-outcome-receipt-'));
  try {
    for (const artifact of data.artifacts) {
      const match = /^release-candidate-outcomes-([1-9]\d*)$/.exec(artifact.name);
      if (!match || artifact.expired || Number(match[1]) >= attempt) continue;
      if (!Number.isSafeInteger(artifact.id) || artifact.id <= 0 ||
          String(artifact.workflow_run?.id) !== bundle.runId || artifact.workflow_run?.head_sha !== bundle.source.revision ||
          artifact.workflow_run?.head_branch !== 'main' || !/^sha256:[0-9a-f]{64}$/.test(artifact.digest ?? '') ||
          !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes > 1024 * 1024) {
        throw new Error('Invalid GitHub metadata for publication receipt ' + artifact.name);
      }
      const { data: zipped } = await githubReleaseRequest('actions/artifacts/' + artifact.id + '/zip', { archive: true });
      if ('sha256:' + createHash('sha256').update(zipped).digest('hex') !== artifact.digest) {
        throw new Error('Publication receipt archive SHA-256 mismatch');
      }
      const zip = path.join(directory, 'receipt.zip');
      writeFileSync(zip, zipped);
      const readReceipt = [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as archive:',
        '    entries = [entry for entry in archive.infolist() if entry.filename == sys.argv[2]]',
        '    if len(entries) != 1 or entries[0].file_size > 1024 * 1024:',
        '        raise ValueError("Invalid publication receipt ZIP entry")',
        '    sys.stdout.buffer.write(archive.read(entries[0]))',
      ].join('\n');
      const receipt = JSON.parse(execFileSync('python3', ['-c', readReceipt, zip, outcomesFile], {
        encoding: 'utf8', maxBuffer: 1024 * 1024,
      }));
      if (receipt.schemaVersion !== 1 || receipt.runId !== bundle.runId || receipt.attempt !== Number(match[1]) ||
          receipt.source?.revision !== bundle.source.revision || receipt.source?.tag !== bundle.source.tag ||
          receipt.preflight !== process.env.PREFLIGHT_SHA512 || !Array.isArray(receipt.packages)) continue;
      for (const entry of receipt.packages) {
        if (entry?.outcome === 'published' && Number.isSafeInteger(entry.uploadedAttempt) &&
            entry.uploadedAttempt >= Number(bundle.preflightAttempt) && entry.uploadedAttempt <= receipt.attempt) {
          receipts.set(entry.name + '@' + entry.version + ':' + entry.sha512, entry.uploadedAttempt);
        }
      }
    }
    return receipts;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function publish(directory, output) {
  const bundle = readBundle(directory);
  requireWritable(bundle);
  if (!process.env.NODE_AUTH_TOKEN) throw new Error('NPM authentication is required to publish');
  await requireBoundReleaseTag(bundle.source);
  mkdirSync(output, { recursive: true });
  const file = path.join(output, outcomesFile);
  const attempt = currentAttempt();
  const outcomes = {
    schemaVersion: 1, source: bundle.source, runId: bundle.runId, attempt, preflight: process.env.PREFLIGHT_SHA512,
    expected: bundle.packages.map(item => item.name + '@' + item.version),
    packages: bundle.packages.map(({ name, version }) => ({
      name, version, outcome: 'failed', reason: 'not attempted',
    })),
  };
  writeJson(file, outcomes);
  let receipts;
  for (const [index, item] of bundle.packages.entries()) {
    const { name, version, disposition } = item;
    try {
      const info = registryInfo(item);
      if (info) assertIntegrity(item, info);
      if (!info && disposition === 'existing') throw new Error('Previously published dependency disappeared: ' + name);
      let uploadedAttempt;
      if (disposition === 'upload') {
        receipts ??= await priorPublicationReceipts(bundle, attempt);
        uploadedAttempt = receipts.get(name + '@' + version + ':' + item.sha512);
        if (info && !uploadedAttempt) throw new Error('No verified upload receipt from this run for ' + name + '@' + version);
        if (!info && uploadedAttempt) throw new Error('Earlier upload is not yet visible in the registry for ' + name + '@' + version);
        if (!info) {
          const tarball = path.join(directory, item.file);
          verifyTarball(tarball, item.sha512);
          checkedNpm(['publish', tarball, '--ignore-scripts', '--provenance', '--access', 'public', '--tag', 'next']);
          uploadedAttempt = attempt;
        }
      }
      outcomes.packages[index] = uploadedAttempt === undefined
        ? { name, version, outcome: 'already-published' }
        : { name, version, outcome: 'published', sha512: item.sha512, uploadedAttempt };
    } catch (error) {
      outcomes.packages[index] = { name, version, outcome: 'failed', reason: error.message };
      writeJson(file, outcomes);
      throw error;
    }
    writeJson(file, outcomes);
  }
  console.log('sha512=' + sha512(file));
}

export function checkOutcomes(bundle, directory) {
  const file = path.join(directory, outcomesFile);
  verifyManifestDigest(file, process.env.OUTCOMES_SHA512, 'OUTCOMES_SHA512');
  const outcomes = json(file);
  if (outcomes.schemaVersion !== 1 || outcomes.source?.tag !== bundle.source.tag ||
      outcomes.source?.revision !== bundle.source.revision || outcomes.preflight !== process.env.PREFLIGHT_SHA512 ||
      outcomes.runId !== bundle.runId || !Number.isSafeInteger(outcomes.attempt) ||
      outcomes.attempt < Number(bundle.preflightAttempt) || outcomes.attempt > currentAttempt() ||
      !Array.isArray(outcomes.packages) || outcomes.packages.length !== bundle.packages.length ||
      !bundle.packages.every((item, index) => {
        const record = outcomes.packages[index];
        if (record?.name !== item.name || record.version !== item.version) return false;
        if (item.disposition === 'existing') return record.outcome === 'already-published';
        return record.outcome === 'published' && record.sha512 === item.sha512 &&
          Number.isSafeInteger(record.uploadedAttempt) && record.uploadedAttempt >= Number(bundle.preflightAttempt) &&
          record.uploadedAttempt <= outcomes.attempt;
      })) throw new Error('Publication outcomes do not match the preflight manifest');
  return outcomes;
}

export function createPromotionReport(outcomes, stage) {
  const { source, runId, preflight } = outcomes;
  const packages = outcomes.packages.filter(item => item.outcome === 'published').map(({ name, version, sha512 }) => ({
    name, version, sha512, status: 'unknown',
  }));
  return {
    schemaVersion: 1, source, runId, preflight, attempt: process.env.GITHUB_RUN_ATTEMPT,
    stage, status: 'in-progress', packages,
  };
}

function verifyRegistryUploads(bundle, { requireLatest = false } = {}) {
  for (const item of bundle.packages) {
    if (item.disposition !== 'upload') continue;
    const info = registryInfo(item);
    if (!info) throw new Error(`Registry metadata unavailable for ${item.name}@${item.version}`);
    assertIntegrity(item, info);
    if (requireLatest && info['dist-tags']?.latest !== item.version) {
      throw new Error(`npm latest does not match the release candidate ${item.name}@${item.version}`);
    }
  }
}

async function verifyPublication(directory, outcomesDirectory, registryReport) {
  const bundle = readBundle(directory, { verifyFiles: false });
  requireWritable(bundle);
  const outcomes = checkOutcomes(bundle, outcomesDirectory);
  await requireBoundReleaseTag(bundle.source);
  if (!registryReport) return;
  try {
    verifyRegistryUploads(bundle);
  } catch (error) {
    const report = createPromotionReport(outcomes, 'registry-verification');
    report.status = 'failed';
    report.reason = error.message;
    writeJson(registryReport, report);
    console.error(`Promotion report: ${JSON.stringify(report)}`);
    throw error;
  }
}

async function publishRelease(directory, outcomesDirectory) {
  const bundle = readBundle(directory, { verifyFiles: false });
  requireWritable(bundle);
  checkOutcomes(bundle, outcomesDirectory);
  await requireBoundReleaseTag(bundle.source);
  verifyRegistryUploads(bundle, { requireLatest: true });
  const { tag, revision } = bundle.source;
  const existing = await githubReleaseRequest('releases/tags/' + encodeURIComponent(tag), { expected: [404] });
  if (existing.status === 200 && existing.data?.tag_name === tag && existing.data.draft === false &&
      existing.data.prerelease === false) return;
  if (existing.status !== 404) throw new Error('GitHub Release state conflicts with the verified candidate');
  const changelog = 'https://github.com/' + process.env.GITHUB_REPOSITORY + '/blob/' + revision
    + '/CHANGELOG.md#' + bundle.notes.anchor;
  const { summary, breaking } = bundle.notes;
  const body = [summary, breaking && '**Breaking:** ' + breaking, 'Full notes: [CHANGELOG.md](' + changelog + ')']
    .filter(Boolean).join('\n\n');
  const result = await githubReleaseRequest('releases', {
    method: 'POST',
    body: { tag_name: tag, target_commitish: revision, name: tag, body, draft: false, prerelease: false },
  });
  if (result.status !== 201) throw new Error('Could not publish the verified GitHub Release');
}

async function main() {
  const [command, first, second, flag, report] = process.argv.slice(2);
  if (!first) throw new Error('Missing release directory');
  if (command === 'source') await checkSource(path.resolve(first));
  else if (command === 'pack' && second) await prepare(path.resolve(first), path.resolve(second));
  else if (command === 'seal') seal(path.resolve(first));
  else if (command === 'verify-preflight') readBundle(path.resolve(first));
  else if (command === 'bind-tag') await bindTag(path.resolve(first));
  else if (command === 'publish' && second) await publish(path.resolve(first), path.resolve(second));
  else if (command === 'verify-publication' && second) {
    if (flag && (flag !== '--verify-registry' || !report)) throw new Error('Expected --verify-registry <promotion-report>');
    await verifyPublication(path.resolve(first), path.resolve(second), report && path.resolve(report));
  } else if (command === 'github-release' && second) await publishRelease(path.resolve(first), path.resolve(second));
  else throw new Error('Invalid release command or missing directory');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error('release-artifacts: ' + error.message);
    process.exitCode = 1;
  }
}
