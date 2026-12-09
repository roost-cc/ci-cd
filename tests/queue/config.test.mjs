import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { loadQueueConfig } from '../../lib/queue/config.mjs';

const EXAMPLE = JSON.parse(await readFile(new URL('./fixtures/config.json', import.meta.url), 'utf8'));

let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ci-cd-queue-config-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

// Writes `config` to a file and loads it; resolves to the error message, or
// null when the config loads.
async function loadError(config, name = 'config.json') {
  const path = join(dir, name);
  await writeFile(path, typeof config === 'string' ? config : JSON.stringify(config));
  try {
    await loadQueueConfig(path);
    return null;
  } catch (error) {
    return error.message;
  }
}

// Every key of the example, as a path of keys. A repo's name is not a key of
// the config: the repos are a map, and the example names two.
function keyPaths(value, prefix = []) {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = [...prefix, key];
    const children = child && typeof child === 'object' && !Array.isArray(child) ? keyPaths(child, path) : [];
    return prefix.length === 1 && prefix[0] === 'repos' ? children : [path, ...children];
  });
}

test('the example config loads', async () => {
  assert.equal(await loadError(EXAMPLE), null);
});

test('a config that leaves out a key fails and names the key', async () => {
  const paths = keyPaths(EXAMPLE);
  assert.ok(paths.some((path) => path.join('.') === 'job.image'));
  assert.ok(paths.some((path) => path.join('.') === 'repos.ci-cd.url'));
  for (const path of paths) {
    const config = structuredClone(EXAMPLE);
    const parent = path.slice(0, -1).reduce((object, key) => object[key], config);
    delete parent[path.at(-1)];
    const message = await loadError(config);
    assert.match(message ?? '', new RegExp(`^- ${RegExp.escape(path.join('.'))}: is required`, 'm'), path.join('.'));
  }
});

test('a job image without a digest fails and names job.image', async () => {
  const config = structuredClone(EXAMPLE);
  config.job.image = 'registry.example.invalid/ci-job:latest';
  assert.match((await loadError(config)) ?? '', /^- job\.image: must match pattern/m);
  config.job.image = 'registry.example.invalid/ci-job@sha256:abc';
  assert.match((await loadError(config)) ?? '', /^- job\.image: must match pattern/m);
});

// Each key whose value a timer waits for, and the most it may be: a Node.js
// timer waits at most 2147483647 ms.
const TIMER_KEYS = [
  { path: ['poll_seconds'], maximum: Math.floor(2147483647 / 1000) },
  { path: ['push', 'backoff_seconds'], maximum: Math.floor(2147483647 / 1000) },
  { path: ['job', 'timeout_minutes'], maximum: Math.floor(2147483647 / 60_000) },
];

for (const { path, maximum } of TIMER_KEYS) {
  test(`a config with ${path.join('.')} over the timer limit is refused and names the key`, async () => {
    const config = structuredClone(EXAMPLE);
    const parent = path.slice(0, -1).reduce((object, key) => object[key], config);
    parent[path.at(-1)] = maximum;
    assert.equal(await loadError(config), null);
    parent[path.at(-1)] = maximum + 1;
    assert.match(
      (await loadError(config)) ?? '',
      new RegExp(`^- ${RegExp.escape(path.join('.'))}: must be <= ${maximum}`, 'm'),
    );
  });
}

test('a config with a key the schema does not know fails and names it', async () => {
  assert.match((await loadError({ ...EXAMPLE, poll_minutes: 1 })) ?? '', /^- poll_minutes: is not allowed here/m);
});

test('a missing or malformed config file fails with its path', async () => {
  const missing = join(dir, 'missing.json');
  await assert.rejects(loadQueueConfig(missing), { message: `queue config not found: ${missing}` });
  assert.match((await loadError('{ "schema":', 'malformed.json')) ?? '', /^Malformed JSON in .*malformed\.json/);
});
