#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const revisionPattern = /^[0-9a-f]{40}$/;

function invalid(message) {
  const error = new Error(message);
  error.exitCode = 2;
  throw error;
}

export async function githubReleaseRequest(endpoint, { method = 'GET', body, expected = [], archive = false } = {}) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) invalid('GITHUB_REPOSITORY is required');
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN is required for source verification');
  const api = (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  const response = await fetch(api + '/repos/' + repository + '/' + endpoint, {
    method,
    headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + process.env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok && !expected.includes(response.status)) {
    throw new Error('GitHub ' + method + ' ' + endpoint + ' failed: HTTP ' + response.status);
  }
  return { status: response.status, data: response.ok
    ? archive ? Buffer.from(await response.arrayBuffer()) : await response.json()
    : null };
}

export async function resolveReleaseTag(tag, { allowMissing = false } = {}) {
  const ref = 'refs/tags/' + tag;
  const reference = await githubReleaseRequest('git/ref/tags/' + encodeURIComponent(tag), {
    expected: allowMissing ? [404] : [],
  });
  if (reference.status === 404) return null;
  if (reference.data?.ref !== ref) throw new Error('GitHub returned a different release ref');
  let object = reference.data.object;
  for (let depth = 0; object?.type === 'tag' && depth < 8; depth++) {
    if (typeof object.sha !== 'string' || !revisionPattern.test(object.sha)) throw new Error('Invalid annotated tag object');
    object = (await githubReleaseRequest('git/tags/' + object.sha)).data?.object;
  }
  if (object?.type !== 'commit' || typeof object.sha !== 'string' || !revisionPattern.test(object.sha)) {
    throw new Error('Release ref does not resolve to a commit');
  }
  return object.sha;
}

export async function requireBoundReleaseTag(source) {
  if (await resolveReleaseTag(source.tag) !== source.revision) {
    throw new Error('Release tag does not match the recorded candidate revision');
  }
}

async function main() {
  const index = process.argv.indexOf('--outcomes');
  if (index === -1 || !process.argv[index + 1]) invalid('--outcomes requires a manifest path');
  const outcomes = JSON.parse(readFileSync(process.argv[index + 1], 'utf8'));
  const source = outcomes?.source;
  if (typeof source?.tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(source.tag)
      || typeof source?.revision !== 'string' || !revisionPattern.test(source.revision)) {
    invalid('Release source metadata is missing or invalid');
  }
  const cli = outcomes.packages?.find(item => item.name === '@switchbot/openapi-cli');
  if (source.tag !== 'v' + cli?.version) invalid('Release tag does not match the CLI candidate version');
  await requireBoundReleaseTag(source);
  process.stdout.write('revision=' + source.revision + '\ntag=' + source.tag + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    process.stderr.write('release-source: ' + error.message + '\n');
    process.exitCode = error?.exitCode === 2 ? 2 : 1;
  }
}
