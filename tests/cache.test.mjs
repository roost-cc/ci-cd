// The result cache (lib/cache.mjs) and its block of the deployment config
// (loadDeploymentConfig), on temporary git repos and a temporary location.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { CACHE_SCHEMA, cacheKey, checkoutTree, isClean, openCache } from '../lib/cache.mjs';
import { RunnerError } from '../lib/runner-error.mjs';
import { DEPLOYMENT_CONFIG_ENV, loadDeploymentConfig } from '../lib/vulns-fix.mjs';

const ROOT = new URL('..', import.meta.url);
const DAY_MS = 24 * 60 * 60 * 1000;
const AUTHOR = ['-c', 'user.name=t', '-c', 'user.email=t@t'];

/** A temp dir removed after the test. */
function tempDir(t, prefix = 'ci-cd-cache-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', [...AUTHOR, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A git repo in a new temp dir with `files` committed. */
function repo(t, files = { 'a.txt': 'a\n', '.gitignore': 'ignored/\n' }) {
  const dir = tempDir(t, 'ci-cd-cache-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** A cache in a new temp dir, and the failures it reported. */
function newCache(t, { location = join(tempDir(t), 'cache'), keepDays = 30 } = {}) {
  const failures = [];
  const cache = openCache({ location, keepDays }, (path, error) => failures.push({ path, error }));
  return { cache, location, failures };
}

/** A stored pass of `stage` at the tree of `dir`, with its reports in a temp dir. */
function pass(t, dir, stage = 'unit') {
  const made = tempDir(t, 'ci-cd-cache-reports-');
  writeFileSync(join(made, 'junit.xml'), '<testsuites/>\n');
  writeFileSync(join(made, 'out.lcov'), 'SF:a.js\nend_of_record\n');
  return {
    pass: {
      tree: checkoutTree(dir),
      stage,
      mode: 'full',
      target: 'local',
      platform: 'linux/amd64',
      commit: git(dir, 'rev-parse', 'HEAD'),
      result: { seconds: 12.5, exit_code: 0, reran: false },
      flakes: [],
      quarantined: [],
    },
    reports: [
      { path: join(made, 'junit.xml'), name: 'junit.xml' },
      { path: join(made, 'out.lcov'), name: 'coverage-1.lcov' },
    ],
  };
}

describe('the deployment config', () => {
  /** Writes a config with `cache` and loads it; returns the result or the error. */
  async function load(t, cache) {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'ages.json'), '{ "age": "7 days" }\n');
    const config = { release_age: { file: 'ages.json', key: 'age' }, ...(cache === undefined ? {} : { cache }) };
    const path = join(dir, 'deployment.json');
    writeFileSync(path, JSON.stringify(config));
    const saved = process.env[DEPLOYMENT_CONFIG_ENV];
    process.env[DEPLOYMENT_CONFIG_ENV] = path;
    try {
      return { dir, path, loaded: await loadDeploymentConfig() };
    } catch (error) {
      return { dir, path, error };
    } finally {
      if (saved === undefined) delete process.env[DEPLOYMENT_CONFIG_ENV];
      else process.env[DEPLOYMENT_CONFIG_ENV] = saved;
    }
  }

  test('returns the cache block with absolute paths', async (t) => {
    const { dir, loaded } = await load(t, { location: '../c', keep_days: 30, run_log: '/var/runs' });
    assert.deepEqual(loaded.cache, { location: join(dir, '..', 'c'), runLog: '/var/runs', keepDays: 30 });
  });

  const bad = [
    ['no cache block', undefined, 'cache'],
    ['a missing location', { keep_days: 30, run_log: 'r' }, 'cache.location'],
    ['an empty run_log', { location: 'c', keep_days: 30, run_log: '' }, 'cache.run_log'],
    ['a missing keep_days', { location: 'c', run_log: 'r' }, 'cache.keep_days'],
    ['a keep_days of 0', { location: 'c', keep_days: 0, run_log: 'r' }, 'cache.keep_days'],
    ['a fractional keep_days', { location: 'c', keep_days: 1.5, run_log: 'r' }, 'cache.keep_days'],
    ['a keep_days as text', { location: 'c', keep_days: '30', run_log: 'r' }, 'cache.keep_days'],
    ['a key the schema does not name', { location: 'c', keep_days: 3, run_log: 'r', keepdays: 1 }, 'cache.keepdays'],
  ];
  for (const [name, cache, key] of bad) {
    test(`fails on ${name}, naming the file and the key`, async (t) => {
      const { path, error } = await load(t, cache);
      assert.ok(error instanceof RunnerError, `expected a RunnerError, got ${error}`);
      assert.match(error.message, new RegExp(`${path.replaceAll('/', '\\/')}: ${key.replace('.', '\\.')}\\b`));
    });

    test(`the schema refuses ${name} too`, async () => {
      const { default: Ajv2020 } = await import('ajv/dist/2020.js');
      const schema = JSON.parse(readFileSync(new URL('schema/ci-cd-deployment.schema.json', ROOT), 'utf8'));
      const config = { release_age: { file: 'ages.json', key: 'age' }, ...(cache === undefined ? {} : { cache }) };
      assert.equal(new Ajv2020().compile(schema)(config), false);
    });
  }
});

describe('the deployment schema', () => {
  const schema = JSON.parse(readFileSync(new URL('schema/ci-cd-deployment.schema.json', ROOT), 'utf8'));

  test('requires cache and describes its three keys', () => {
    assert.ok(schema.required.includes('cache'));
    const block = schema.properties.cache;
    assert.deepEqual([...block.required].sort(), ['keep_days', 'location', 'run_log']);
    assert.equal(block.additionalProperties, false);
    for (const key of block.required) assert.ok(block.properties[key].description, key);
  });

  test("the README's example parses and matches the schema", async () => {
    const { default: Ajv2020 } = await import('ajv/dist/2020.js');
    const validate = new Ajv2020().compile(schema);
    const readme = readFileSync(new URL('README.md', ROOT), 'utf8');
    const example = /\*\*Deployment config\.\*\*[^]*?```json\n([^]*?)```/.exec(readme)[1];
    const config = JSON.parse(example);
    assert.ok(validate(config), JSON.stringify(validate.errors));
    const { cache, ...withoutCache } = config;
    assert.ok(cache);
    assert.equal(validate(withoutCache), false);
  });
});

describe('the key', () => {
  const parts = { tree: 'a'.repeat(40), stage: 'unit', mode: 'full', target: 'local', platform: 'linux/amd64' };

  test('is the same for the same parts, and SHA-256 hex', () => {
    assert.equal(cacheKey({ ...parts }), cacheKey({ ...parts }));
    assert.match(cacheKey(parts), /^[0-9a-f]{64}$/);
  });

  const changes = { tree: 'b'.repeat(40), stage: 'lint', mode: 'fast', target: 'ci', platform: 'linux/arm64' };
  for (const [name, value] of Object.entries(changes)) {
    test(`changes with ${name}`, () => {
      assert.notEqual(cacheKey({ ...parts, [name]: value }), cacheKey(parts));
    });
  }

  test('a run with no target or platform has a key of its own', () => {
    const none = { ...parts, target: null, platform: null };
    assert.notEqual(cacheKey(none), cacheKey(parts));
    assert.equal(cacheKey({ tree: parts.tree, stage: parts.stage, mode: parts.mode }), cacheKey(none));
  });
});

describe('a clean checkout', () => {
  test('a new commit is clean', (t) => {
    assert.equal(isClean(repo(t)), true);
  });

  test('a changed tracked file is not clean', (t) => {
    const dir = repo(t);
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    assert.equal(isClean(dir), false);
  });

  test('an untracked file is not clean, also in a new directory', (t) => {
    const dir = repo(t);
    mkdirSync(join(dir, 'new'));
    writeFileSync(join(dir, 'new', 'b.txt'), 'b\n');
    assert.equal(isClean(dir), false);
  });

  test('an ignored file does not count', (t) => {
    const dir = repo(t);
    mkdirSync(join(dir, 'ignored'));
    writeFileSync(join(dir, 'ignored', 'out.txt'), 'x\n');
    assert.equal(isClean(dir), true);
  });

  test('a directory that is not a checkout is not clean and has no tree', (t) => {
    const dir = tempDir(t);
    assert.equal(isClean(dir), false);
    assert.equal(checkoutTree(dir), null);
  });
});

describe('an entry', () => {
  test('is found from another checkout of the same tree, and restored', async (t) => {
    const first = repo(t);
    const second = repo(t);
    assert.equal(checkoutTree(first), checkoutTree(second));
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, first);
    const key = await cache.store(stored, reports);
    assert.equal(key, cacheKey(stored));

    const lookupKey = cacheKey({ ...stored, tree: checkoutTree(second) });
    assert.equal(lookupKey, key);
    const entry = await cache.lookup(lookupKey);
    assert.deepEqual(Object.keys(entry), [
      'schema',
      'key',
      'tree',
      'stage',
      'mode',
      'target',
      'platform',
      'commit',
      'environment',
      'finished',
      'result',
      'flakes',
      'quarantined',
    ]);
    assert.equal(entry.schema, CACHE_SCHEMA);
    assert.equal(entry.key, key);
    assert.equal(entry.tree, stored.tree);
    assert.equal(entry.commit, stored.commit);
    assert.equal(entry.environment, hostname());
    assert.ok(!Number.isNaN(Date.parse(entry.finished)));
    assert.deepEqual(entry.result, stored.result);
    assert.deepEqual([entry.stage, entry.mode, entry.target, entry.platform], ['unit', 'full', 'local', 'linux/amd64']);

    const entryJson = join(location, 'results', key, 'entry.json');
    const old = new Date(Date.now() - 5 * DAY_MS);
    utimesSync(entryJson, old, old);
    const reportsDir = join(tempDir(t), 'reports', 'unit');
    assert.equal(await cache.restore(key, reportsDir), true);
    assert.deepEqual(readdirSync(reportsDir).sort(), ['coverage-1.lcov', 'junit.xml']);
    assert.equal(readFileSync(join(reportsDir, 'junit.xml'), 'utf8'), '<testsuites/>\n');
    assert.ok(Date.now() - statSync(entryJson).mtimeMs < DAY_MS);
    assert.deepEqual(failures, []);
  });

  test('a key with no entry finds nothing and reports nothing', async (t) => {
    const { cache, failures } = newCache(t);
    assert.equal(await cache.lookup(cacheKey({ tree: 'a', stage: 'unit', mode: 'full' })), null);
    assert.deepEqual(failures, []);
  });

  test('an entry that does not parse is reported and finds nothing', async (t) => {
    const { cache, location, failures } = newCache(t);
    const key = cacheKey({ tree: 'a', stage: 'unit', mode: 'full' });
    mkdirSync(join(location, 'results', key), { recursive: true });
    writeFileSync(join(location, 'results', key, 'entry.json'), '{ not json');
    assert.equal(await cache.lookup(key), null);
    assert.equal(failures.length, 1);
  });

  // Each field that a reused stage reads, missing or of the wrong shape.
  const broken = [
    ['no flakes', (entry) => delete entry.flakes],
    ['a flake with no id', (entry) => (entry.flakes = [{ stage: 'unit' }])],
    ['no quarantined', (entry) => delete entry.quarantined],
    ['a quarantined test with no bug', (entry) => (entry.quarantined = [{ stage: 'unit', id: 'a' }])],
    ['no result seconds', (entry) => delete entry.result.seconds],
    ['a commit that is no commit id', (entry) => (entry.commit = 'main')],
    ['an environment that is no string', (entry) => (entry.environment = 7)],
    ['a finished that is no time', (entry) => (entry.finished = 'yesterday')],
    ['another schema', (entry) => (entry.schema = 'ci-cd-cache/v2')],
  ];
  for (const [name, change] of broken) {
    test(`an entry with ${name} is reported, finds nothing, and the next store replaces it`, async (t) => {
      const { cache, location, failures } = newCache(t);
      const { pass: stored, reports } = pass(t, repo(t));
      const key = await cache.store(stored, reports);
      const entryJson = join(location, 'results', key, 'entry.json');
      const entry = JSON.parse(readFileSync(entryJson, 'utf8'));
      change(entry);
      writeFileSync(entryJson, JSON.stringify(entry));
      assert.equal(await cache.lookup(key), null);
      assert.equal(failures.length, 1);
      assert.match(failures[0].error.message, new RegExp(`^not a ${CACHE_SCHEMA} entry of key ${key}: `));
      assert.equal(await cache.store(stored, reports), key);
      assert.deepEqual(readdirSync(join(location, 'results')), [key]);
      assert.equal((await cache.lookup(key)).commit, stored.commit);
      assert.equal(failures.length, 1);
    });
  }
});

describe('a store', () => {
  test('keeps the first entry of a key and leaves no other directory', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const first = pass(t, dir);
    const key = await cache.store(first.pass, first.reports);
    const second = pass(t, dir);
    second.pass.commit = 'f'.repeat(40);
    assert.equal(await cache.store(second.pass, second.reports), key);
    assert.deepEqual(readdirSync(join(location, 'results')), [key]);
    assert.equal((await cache.lookup(key)).commit, first.pass.commit);
    assert.deepEqual(failures, []);
  });

  test('that fails leaves no partly written entry under the key', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, dir);
    reports.push({ path: join(tempDir(t), 'missing.xml'), name: 'junit-2.xml' });
    assert.equal(await cache.store(stored, reports), null);
    assert.equal(failures.length, 1);
    assert.deepEqual(readdirSync(join(location, 'results')), []);
  });

  for (const [name, missing] of [
    ['left out', {}],
    ['undefined', { target: undefined, platform: undefined }],
  ]) {
    test(`with target and platform ${name} writes them as null, the values of its key`, async (t) => {
      const dir = repo(t);
      const { cache, failures } = newCache(t);
      const { pass: full, reports } = pass(t, dir);
      const { target, platform, ...rest } = full;
      const key = await cache.store({ ...rest, ...missing }, reports);
      assert.equal(key, cacheKey({ tree: rest.tree, stage: rest.stage, mode: rest.mode, target: null, platform: null }));
      const entry = await cache.lookup(key);
      assert.equal(entry.target, null);
      assert.equal(entry.platform, null);
      assert.deepEqual(failures, []);
    });
  }

  test("a store replaces a directory under the key's name that has no entry.json", async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, dir);
    const key = cacheKey(stored);
    mkdirSync(join(location, 'results', key, 'reports'), { recursive: true });
    writeFileSync(join(location, 'results', key, 'reports', 'junit.xml'), '<testsuites/>\n');
    assert.equal(await cache.store(stored, reports), key);
    assert.equal((await cache.lookup(key)).commit, stored.commit);
    assert.deepEqual(readdirSync(join(location, 'results')), [key]);
    assert.deepEqual(failures, []);
  });
});

describe('removal', () => {
  test('removes old entries and old unfinished writes, and keeps the others', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t, { keepDays: 10 });
    const keys = [];
    for (const stage of ['unit', 'lint']) {
      const { pass: stored, reports } = pass(t, dir, stage);
      keys.push(await cache.store(stored, reports));
    }
    const [oldKey, newKey] = keys;
    const results = join(location, 'results');
    const age = (path, days) => {
      const when = new Date(Date.now() - days * DAY_MS);
      utimesSync(path, when, when);
    };
    age(join(results, oldKey, 'entry.json'), 11);
    age(join(results, newKey, 'entry.json'), 9);
    for (const [name, days] of [
      ['.tmp-old', 2],
      ['.tmp-new', 0.5],
    ]) {
      mkdirSync(join(results, name));
      age(join(results, name), days);
    }
    await cache.removeOld();
    assert.deepEqual(readdirSync(results).sort(), ['.tmp-new', newKey].sort());
    assert.deepEqual(failures, []);
  });

  test('renames an entry out of the key before it deletes it', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t, { keepDays: 10 });
    const { pass: stored, reports } = pass(t, dir);
    const key = await cache.store(stored, reports);
    const results = join(location, 'results');
    const old = new Date(Date.now() - 11 * DAY_MS);
    utimesSync(join(results, key, 'entry.json'), old, old);
    // A removal that cannot delete the reports stops part way. The key's name
    // is already free, and what is left is an unfinished directory.
    chmodSync(join(results, key, 'reports'), 0o500);
    try {
      await cache.removeOld();
      assert.equal(failures.length, 1);
      const left = readdirSync(results);
      assert.equal(left.length, 1);
      assert.ok(left[0].startsWith('.tmp-'), left[0]);
      assert.equal(await cache.store(stored, reports), key);
      assert.equal((await cache.lookup(key)).commit, stored.commit);
    } finally {
      for (const name of readdirSync(results)) chmodSync(join(results, name, 'reports'), 0o700);
    }
  });

  for (const [name, days] of [
    ['an old', 400],
    ['a new', 0],
  ]) {
    test(`removes ${name} directory under a key's name that has no entry.json`, async (t) => {
      const dir = repo(t);
      const { cache, location, failures } = newCache(t, { keepDays: 10 });
      const { pass: stored, reports } = pass(t, dir);
      const key = cacheKey(stored);
      const partial = join(location, 'results', key);
      mkdirSync(join(partial, 'reports'), { recursive: true });
      writeFileSync(join(partial, 'reports', 'junit.xml'), '<testsuites/>\n');
      const when = new Date(Date.now() - days * DAY_MS);
      utimesSync(partial, when, when);
      await cache.removeOld();
      assert.deepEqual(readdirSync(join(location, 'results')), []);
      assert.deepEqual(failures, []);
    });
  }

  test('of one key removes its entry and keeps the others; a key with no entry is no failure', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const keys = [];
    for (const stage of ['unit', 'lint']) {
      const { pass: stored, reports } = pass(t, dir, stage);
      keys.push(await cache.store(stored, reports));
    }
    assert.equal(await cache.remove(keys[0]), true);
    assert.equal(await cache.lookup(keys[0]), null);
    assert.deepEqual(readdirSync(join(location, 'results')), [keys[1]]);
    assert.equal(await cache.remove(keys[0]), true);
    assert.deepEqual(failures, []);
  });

  test('of a cache that does not exist yet does nothing', async (t) => {
    const { cache, failures } = newCache(t);
    await cache.removeOld();
    assert.deepEqual(failures, []);
  });
});

describe('a location that cannot be read or written', () => {
  test('each operation reports the failure and throws nothing', async (t) => {
    const dir = repo(t);
    const location = join(tempDir(t), 'a-file');
    writeFileSync(location, 'not a directory\n');
    const { cache, failures } = newCache(t, { location });
    const { pass: stored, reports } = pass(t, dir);
    const key = cacheKey(stored);

    assert.equal(await cache.lookup(key), null);
    assert.equal(await cache.restore(key, join(tempDir(t), 'reports')), false);
    assert.equal(await cache.store(stored, reports), null);
    await cache.removeOld();
    assert.equal(await cache.remove(key), false);
    assert.equal(failures.length, 5);
    for (const failure of failures) {
      assert.ok(failure.path.startsWith(location), failure.path);
      assert.ok(failure.error instanceof Error);
    }
    assert.equal(existsSync(join(location, 'results')), false);
  });
});
