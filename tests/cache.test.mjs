// The result cache (lib/cache.mjs) and its block of the deployment config
// (loadDeploymentConfig), on temporary git repos and a temporary location.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { CACHE_SCHEMA, cacheKey, checkoutTree, isClean, openCache, unitId, unitKey } from '../lib/cache.mjs';
import { withFileLock } from '../lib/file-lock.mjs';
import { RunnerError } from '../lib/runner-error.mjs';
import { DEPLOYMENT_RECORDER_SCHEMA, SHA256_HEX, validateCacheEntry } from '../lib/schemas.mjs';
import { DAY_MS } from '../lib/time.mjs';
import { DEPLOYMENT_CONFIG_ENV, loadDeploymentConfig } from '../lib/vulns-fix.mjs';
import { git, repo as gitRepo } from './git-repo.mjs';
import { tempDir as tempDirWithPrefix } from './temp-dir.mjs';

const ROOT = new URL('..', import.meta.url);

const tempDir = (t, prefix = 'ci-cd-cache-') => tempDirWithPrefix(t, prefix);

/** A git repo in a new temp dir with `files` committed. */
const repo = (t, files = { 'a.txt': 'a\n', '.gitignore': 'ignored/\n' }) => gitRepo(t, files, 'ci-cd-cache-repo-');

/** A cache in a new temp dir, and the failures it reported. */
function newCache(t, { location = join(tempDir(t), 'cache'), keepDays = 30 } = {}) {
  const failures = [];
  const cache = openCache({ location, keepDays }, (path, error) => failures.push({ path, error }));
  return { cache, location, failures };
}

// The reports of a pass of a test stage in these tests, as the cache checks
// them: a JUnit report and the first of a list of coverage reports.
const NAMES = {
  required: ['coverage-1.lcov', 'junit.xml'],
  retried: ['junit.first.xml'],
};
// The reports of a pass of a stage that collects none.
const NO_REPORTS = { required: [], retried: [] };

/**
 * A stored pass of `stage` at the tree of `dir`, and for a test stage a temp
 * dir with its reports (NAMES) under their collected names, else null.
 */
function pass(t, dir, stage = 'unit') {
  let made = null;
  if (!['lint', 'typecheck'].includes(stage)) {
    made = tempDir(t, 'ci-cd-cache-reports-');
    writeFileSync(join(made, 'junit.xml'), '<testsuites/>\n');
    writeFileSync(join(made, 'coverage-1.lcov'), 'SF:a.js\nend_of_record\n');
  }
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
    reports: made,
  };
}

/** Changes the entry.json of `key` with `change(entry)`. */
function editEntry(location, key, change) {
  const entryJson = join(location, 'results', key, 'entry.json');
  const entry = JSON.parse(readFileSync(entryJson, 'utf8'));
  change(entry);
  writeFileSync(entryJson, JSON.stringify(entry));
}

/** The example of the README's paragraph "Deployment config", parsed. */
function readmeDeployment() {
  const readme = readFileSync(new URL('README.md', ROOT), 'utf8');
  return JSON.parse(/\*\*Deployment config\.\*\*[^]*?```json\n([^]*?)```/.exec(readme)[1]);
}

// A `recorder` value that leaves the key out of the config.
const NO_RECORDER = Symbol('no recorder');

/** A deployment config; a `cache` of undefined, or NO_RECORDER, leaves that key out. */
function deployment(cache, recorder) {
  return {
    release_age: { file: 'ages.json', key: 'age' },
    ...(cache === undefined ? {} : { cache }),
    ...(recorder === NO_RECORDER ? {} : { recorder }),
  };
}

describe('the deployment config', () => {
  /** Writes a config with `cache` and `recorder` and loads it; returns the result or the error. */
  async function load(t, cache, recorder = null) {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'ages.json'), '{ "age": "7 days" }\n');
    const path = join(dir, 'deployment.json');
    writeFileSync(path, JSON.stringify(deployment(cache, recorder)));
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
    const { dir, loaded } = await load(t, {
      location: '../c',
      keep_days: 30,
      run_log: '/var/runs',
    });
    assert.deepEqual(loaded.cache, {
      location: join(dir, '..', 'c'),
      runLog: '/var/runs',
      keepDays: 30,
    });
  });

  const CACHE = { location: 'c', keep_days: 30, run_log: 'r' };
  const example = readmeDeployment();
  // The recorder's command line of the README's example.
  const COMMAND = example.recorder.command;

  /** Whether the deployment schema accepts a config with `cache` and `recorder`. */
  async function schemaAccepts(cache, recorder) {
    const { default: Ajv2020 } = await import('ajv/dist/2020.js');
    const schema = JSON.parse(readFileSync(new URL('schema/ci-cd-deployment.schema.json', ROOT), 'utf8'));
    return new Ajv2020().compile(schema)(deployment(cache, recorder));
  }

  // [the case, cache, recorder]: the loader and the schema both accept each one.
  const good = [
    ['a relative and an absolute path', { location: '../c', keep_days: 30, run_log: '/var/runs' }, null],
    ['a keep_days of 1', { location: 'c', keep_days: 1, run_log: 'r' }, null],
    ['a recorder of null', CACHE, null],
    ['a command line of one word', CACHE, { command: ['recorder'] }],
    ["the README's example", example.cache, example.recorder],
  ];
  for (const [name, cache, recorder] of good) {
    test(`loads ${name}`, async (t) => {
      const { loaded, error } = await load(t, cache, recorder);
      assert.equal(error, undefined);
      assert.deepEqual(loaded.recorder, recorder);
    });

    test(`the schema accepts ${name} too`, async () => {
      assert.equal(await schemaAccepts(cache, recorder), true);
    });
  }

  // [the case, cache, recorder, the key that the message names]
  const bad = [
    ['no cache block', undefined, null, 'cache'],
    ['a cache as a list', [CACHE], null, 'cache'],
    ['a missing location', { keep_days: 30, run_log: 'r' }, null, 'cache.location'],
    ['an empty run_log', { location: 'c', keep_days: 30, run_log: '' }, null, 'cache.run_log'],
    ['a missing keep_days', { location: 'c', run_log: 'r' }, null, 'cache.keep_days'],
    ['a keep_days of 0', { location: 'c', keep_days: 0, run_log: 'r' }, null, 'cache.keep_days'],
    ['a fractional keep_days', { location: 'c', keep_days: 1.5, run_log: 'r' }, null, 'cache.keep_days'],
    ['a keep_days as text', { location: 'c', keep_days: '30', run_log: 'r' }, null, 'cache.keep_days'],
    [
      'a key the schema does not name',
      { location: 'c', keep_days: 3, run_log: 'r', keepdays: 1 },
      null,
      'cache.keepdays',
    ],
    ['no recorder key', CACHE, NO_RECORDER, 'recorder'],
    ['a recorder of true', CACHE, true, 'recorder'],
    ['a recorder as text', CACHE, 'sudo bpftrace', 'recorder'],
    ['a recorder as a list', CACHE, COMMAND, 'recorder'],
    ['a recorder with no command', CACHE, {}, 'recorder.command'],
    ['a command as text', CACHE, { command: 'sudo bpftrace' }, 'recorder.command'],
    ['an empty command', CACHE, { command: [] }, 'recorder.command'],
    ['a word that is not a string', CACHE, { command: ['sudo', 1] }, 'recorder.command'],
    ['an empty word', CACHE, { command: ['sudo', ''] }, 'recorder.command'],
    ['a key beside command', CACHE, { command: COMMAND, user: 1000 }, 'recorder.user'],
  ];
  for (const [name, cache, recorder, key] of bad) {
    test(`fails on ${name}, naming the file and the key`, async (t) => {
      const { path, error } = await load(t, cache, recorder);
      assert.ok(error instanceof RunnerError, `expected a RunnerError, got ${error}`);
      assert.match(error.message, new RegExp(`${path.replaceAll('/', '\\/')}: ${key.replace('.', '\\.')}\\b`));
    });

    test(`the schema refuses ${name} too`, async () => {
      assert.equal(await schemaAccepts(cache, recorder), false);
    });
  }

  test("the schema's type of recorder decides whether the loader takes null", async (t) => {
    const { type } = DEPLOYMENT_RECORDER_SCHEMA;
    DEPLOYMENT_RECORDER_SCHEMA.type = 'object';
    t.after(() => (DEPLOYMENT_RECORDER_SCHEMA.type = type));
    const { path, error } = await load(t, CACHE, null);
    assert.ok(error instanceof RunnerError, `expected a RunnerError, got ${error}`);
    assert.ok(error.message.includes(`${path}: recorder must be an object with command; got null.`), error.message);
  });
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

  test('requires recorder and describes it and its command', () => {
    assert.ok(schema.required.includes('recorder'));
    const block = schema.properties.recorder;
    assert.ok(block.description);
    assert.deepEqual(block.required, ['command']);
    assert.equal(block.additionalProperties, false);
    assert.ok(block.properties.command.description);
  });

  test("the README's example parses and matches the schema", async () => {
    const { default: Ajv2020 } = await import('ajv/dist/2020.js');
    const validate = new Ajv2020().compile(schema);
    const config = readmeDeployment();
    assert.ok(validate(config), JSON.stringify(validate.errors));
    const { cache, ...withoutCache } = config;
    assert.ok(cache);
    assert.equal(validate(withoutCache), false);
    const { recorder, ...withoutRecorder } = config;
    assert.ok(recorder);
    assert.equal(validate(withoutRecorder), false);
  });
});

describe('the key', () => {
  const parts = {
    tree: 'a'.repeat(40),
    stage: 'unit',
    mode: 'full',
    target: 'local',
    platform: 'linux/amd64',
  };

  test('is the same for the same parts, and SHA-256 hex', () => {
    assert.equal(cacheKey({ ...parts }), cacheKey({ ...parts }));
    assert.match(cacheKey(parts), SHA256_HEX);
  });

  const changes = {
    tree: 'b'.repeat(40),
    stage: 'lint',
    mode: 'fast',
    target: 'ci',
    platform: 'linux/arm64',
  };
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

describe("a unit's id and keys", () => {
  const parts = {
    project: 'p',
    stage: 'unit',
    unit: 'tests/a.test.js',
    mode: 'full',
    target: 'local',
    platform: 'x',
  };
  const id = unitId(parts);
  const files = [
    ['lib/a.js', 'a'.repeat(40)],
    ['lib/gone.js', null],
  ];

  test('the id is SHA-256 hex, and changes with each part', () => {
    assert.match(id, SHA256_HEX);
    assert.equal(unitId({ ...parts }), id);
    const changes = {
      project: 'q',
      stage: 'integration',
      unit: 'tests/b.test.js',
      mode: 'fast',
      target: 'ci',
      platform: 'y',
    };
    for (const [name, value] of Object.entries(changes)) assert.notEqual(unitId({ ...parts, [name]: value }), id, name);
    assert.equal(
      unitId({ ...parts, target: undefined, platform: undefined }),
      unitId({ ...parts, target: null, platform: null }),
    );
  });

  test("the list form changes with the list's name, the common hash and each file and its hash", () => {
    const list = `${'e'.repeat(64)}.json`;
    const key = unitKey(id, { list, common: 'c'.repeat(64), files });
    assert.match(key, SHA256_HEX);
    assert.equal(
      unitKey(id, {
        list,
        common: 'c'.repeat(64),
        files: files.map((file) => [...file]),
      }),
      key,
    );
    assert.notEqual(
      unitKey(id, {
        list: `${'f'.repeat(64)}.json`,
        common: 'c'.repeat(64),
        files,
      }),
      key,
    );
    assert.notEqual(unitKey(id, { list, common: 'd'.repeat(64), files }), key);
    assert.notEqual(unitKey(id, { list, common: 'c'.repeat(64), files: [files[0]] }), key);
    assert.notEqual(
      unitKey(id, {
        list,
        common: 'c'.repeat(64),
        files: [files[0], ['lib/gone.js', 'b'.repeat(40)]],
      }),
      key,
    );
    assert.notEqual(
      unitKey(unitId({ ...parts, unit: 'other' }), {
        list,
        common: 'c'.repeat(64),
        files,
      }),
      key,
    );
  });

  test('the tree form changes with the tree, and is not a list form', () => {
    const key = unitKey(id, { tree: 'a'.repeat(40) });
    assert.notEqual(unitKey(id, { tree: 'b'.repeat(40) }), key);
    assert.notEqual(unitKey(id, { common: 'a'.repeat(40), files: [] }), key);
  });
});

describe("the lists of a unit's inputs", () => {
  const id = unitId({ project: 'p', stage: 'unit', unit: 'a', mode: 'full' });

  test('are read back, the most recently used first, each under a random name of its own', async (t) => {
    const { cache, location, failures } = newCache(t);
    assert.deepEqual(await cache.lists(id), []);
    const first = await cache.writeList(id, ['lib/a.js']);
    const second = await cache.writeList(id, ['lib/a.js', 'lib/b.js']);
    const old = new Date(Date.now() - DAY_MS);
    utimesSync(join(location, 'units', id, first), old, old);
    assert.deepEqual(await cache.lists(id), [
      { name: second, files: ['lib/a.js', 'lib/b.js'] },
      { name: first, files: ['lib/a.js'] },
    ]);
    const text = readFileSync(join(location, 'units', id, first), 'utf8');
    assert.deepEqual(JSON.parse(text), {
      schema: 'ci-cd-inputs/v1',
      files: ['lib/a.js'],
    });
    assert.match(first, /^[0-9a-f]{64}\.json$/);
    assert.notEqual(first, `${createHash('sha256').update(text).digest('hex')}.json`);
    // Written again, the first list keeps its name, is marked as used, and comes first.
    assert.equal(await cache.writeList(id, ['lib/a.js']), first);
    assert.equal((await cache.lists(id))[0].name, first);
    assert.deepEqual(failures, []);
  });

  test('two runs that write one list leave one file', async (t) => {
    const { cache, location, failures } = newCache(t);
    const names = await Promise.all([cache.writeList(id, ['lib/a.js']), cache.writeList(id, ['lib/a.js'])]);
    assert.equal(names[0], names[1]);
    assert.deepEqual(readdirSync(join(location, 'units', id)), [names[0]]);
    assert.deepEqual(failures, []);
  });

  test("a file with a list's name that is no valid regular file is a failure, and is removed", async (t) => {
    const { cache, location, failures } = newCache(t);
    const good = await cache.writeList(id, ['lib/a.js']);
    const dir = join(location, 'units', id);
    const outside = join(tempDir(t, 'ci-cd-cache-outside-'), 'list.json');
    writeFileSync(outside, readFileSync(join(dir, good)));
    const bad = {
      notJson: `${'1'.repeat(64)}.json`,
      invalid: `${'2'.repeat(64)}.json`,
      link: `${'3'.repeat(64)}.json`,
      fifo: `${'4'.repeat(64)}.json`,
      directory: `${'5'.repeat(64)}.json`,
    };
    writeFileSync(join(dir, bad.notJson), 'not json');
    writeFileSync(join(dir, bad.invalid), '{"schema":"ci-cd-inputs/v1"}\n');
    symlinkSync(outside, join(dir, bad.link));
    assert.equal(spawnSync('mkfifo', [join(dir, bad.fifo)]).status, 0);
    mkdirSync(join(dir, bad.directory));
    // A named pipe with no writer: the read does not wait for one.
    assert.deepEqual(await cache.lists(id), [{ name: good, files: ['lib/a.js'] }]);
    assert.deepEqual(readdirSync(dir), [good]);
    assert.deepEqual(
      failures.map((failure) => failure.path).sort(),
      Object.values(bad)
        .map((name) => join(dir, name))
        .sort(),
    );
    assert.equal(existsSync(outside), true);
  });

  test('a list that cannot be read now is removed, so the same list written later has a new name', async (t) => {
    if (process.getuid?.() === 0) return t.skip('root reads any file');
    const { cache, location, failures } = newCache(t);
    const first = await cache.writeList(id, ['lib/a.js']);
    const path = join(location, 'units', id, first);
    chmodSync(path, 0o000);
    assert.deepEqual(await cache.lists(id), []);
    assert.equal(existsSync(path), false);
    assert.deepEqual(
      failures.map((failure) => failure.path),
      [path],
    );
    const again = await cache.writeList(id, ['lib/a.js']);
    assert.notEqual(again, first);
    assert.deepEqual(await cache.lists(id), [{ name: again, files: ['lib/a.js'] }]);
  });

  test("a unit's directory that cannot be read is removed", async (t) => {
    if (process.getuid?.() === 0) return t.skip('root reads any directory');
    const { cache, location, failures } = newCache(t);
    const first = await cache.writeList(id, ['lib/a.js']);
    const dir = join(location, 'units', id);
    chmodSync(dir, 0o000);
    // The directory moves out of its place; its removal can then fail, as it
    // does here, and removeOld deletes what is left.
    try {
      assert.deepEqual(await cache.lists(id), []);
      assert.equal(existsSync(dir), false);
      assert.ok(failures.length > 0);
      assert.notEqual(await cache.writeList(id, ['lib/a.js']), first);
    } finally {
      for (const name of readdirSync(join(location, 'units'))) chmodSync(join(location, 'units', name), 0o700);
    }
  });

  test('a list that another run removed is written again, under a new name', async (t) => {
    const { cache, location, failures } = newCache(t);
    const name = await cache.writeList(id, ['lib/a.js']);
    rmSync(join(location, 'units', id), { recursive: true });
    const again = await cache.writeList(id, ['lib/a.js']);
    assert.notEqual(again, name);
    assert.deepEqual(await cache.lists(id), [{ name: again, files: ['lib/a.js'] }]);
    assert.deepEqual(failures, []);
  });

  test('dropLists removes each list of a unit, and only of that unit', async (t) => {
    const { cache, location, failures } = newCache(t);
    await cache.writeList(id, ['lib/a.js']);
    await cache.writeList(id, ['lib/b.js']);
    const other = unitId({
      project: 'p',
      stage: 'unit',
      unit: 'b',
      mode: 'full',
    });
    const kept = await cache.writeList(other, ['lib/c.js']);
    assert.equal(await cache.dropLists(id, () => false), false);
    assert.equal((await cache.lists(id)).length, 2);
    assert.equal(await cache.dropLists(id), true);
    assert.deepEqual(await cache.lists(id), []);
    assert.equal(existsSync(join(location, 'units', id)), false);
    assert.deepEqual(await cache.lists(other), [{ name: kept, files: ['lib/c.js'] }]);
    assert.equal(await cache.dropLists(id), true);
    assert.deepEqual(failures, []);
  });

  test('removeOld removes each list that no run used for keep_days days, and a directory left empty', async (t) => {
    const { cache, location, failures } = newCache(t, { keepDays: 2 });
    const kept = await cache.writeList(id, ['lib/a.js']);
    const old = await cache.writeList(id, ['lib/b.js']);
    const other = unitId({
      project: 'p',
      stage: 'unit',
      unit: 'b',
      mode: 'full',
    });
    const alone = await cache.writeList(other, ['lib/c.js']);
    const unfinished = join(location, 'units', id, '.tmp-left');
    writeFileSync(unfinished, '{}');
    const past = new Date(Date.now() - 3 * DAY_MS);
    for (const path of [join(location, 'units', id, old), join(location, 'units', other, alone), unfinished]) {
      utimesSync(path, past, past);
    }
    await cache.removeOld();
    assert.deepEqual(readdirSync(join(location, 'units', id)), [kept]);
    assert.equal(existsSync(join(location, 'units', other)), false);
    assert.deepEqual(failures, []);
  });

  test('two runs that remove old lists at the same time report no failure', async (t) => {
    for (let round = 0; round < 10; round += 1) {
      const { cache: first, location, failures } = newCache(t, { keepDays: 30 });
      const second = openCache({ location, keepDays: 30 }, (path, error) => failures.push({ path, error }));
      const past = new Date(Date.now() - 40 * DAY_MS);
      for (let unit = 0; unit < 5; unit += 1) {
        const other = unitId({
          project: 'p',
          stage: 'unit',
          unit: `u${unit}`,
          mode: 'full',
        });
        const name = await first.writeList(other, ['lib/a.js']);
        utimesSync(join(location, 'units', other, name), past, past);
      }
      await Promise.all([first.removeOld(), second.removeOld()]);
      assert.deepEqual(readdirSync(join(location, 'units')), []);
      assert.deepEqual(failures, [], `round ${round}`);
    }
  });

  // A directory outside the cache with old files that a removal of old lists
  // would take: an unfinished list, a list, and another file.
  function outsideDir(t) {
    const dir = tempDir(t, 'ci-cd-cache-outside-');
    const names = ['.tmp-unrelated', `${'a'.repeat(64)}.json`, 'other'];
    const past = new Date(Date.now() - 40 * DAY_MS);
    for (const name of names) {
      writeFileSync(join(dir, name), '{ "schema": "ci-cd-inputs/v1", "files": [] }\n');
      utimesSync(join(dir, name), past, past);
    }
    return { dir, names };
  }

  test('a unit directory that is a symbolic link is a failure, and nothing outside the cache goes', async (t) => {
    const { cache, location, failures } = newCache(t, { keepDays: 30 });
    const real = await cache.writeList(id, ['lib/a.js']);
    const past = new Date(Date.now() - 40 * DAY_MS);
    utimesSync(join(location, 'units', id, real), past, past);
    const outside = outsideDir(t);
    const linked = 'b'.repeat(64);
    symlinkSync(outside.dir, join(location, 'units', linked));
    await cache.removeOld();
    assert.deepEqual(readdirSync(outside.dir).sort(), outside.names.sort());
    // The real directory's old list goes, and so does the directory.
    assert.equal(existsSync(join(location, 'units', id)), false);
    assert.deepEqual(
      failures.map((failure) => failure.path),
      [join(location, 'units', linked)],
    );
    // A write of the linked unit's lists fails too, and writes nothing there.
    assert.equal(await cache.writeList(linked, ['lib/a.js']), null);
    assert.equal(failures.length, 2);
    // A read fails, and takes the link out of the cache: the lists behind it
    // are no lists of the cache, and nothing outside goes.
    assert.deepEqual(await cache.lists(linked), []);
    assert.equal(failures.length, 3);
    assert.equal(existsSync(join(location, 'units', linked)), false);
    assert.deepEqual(readdirSync(outside.dir).sort(), outside.names.sort());
  });

  test('a units directory that is a symbolic link is a failure, and nothing outside the cache goes', async (t) => {
    const { cache, location, failures } = newCache(t, { keepDays: 30 });
    const outside = outsideDir(t);
    const linked = 'b'.repeat(64);
    mkdirSync(join(outside.dir, linked));
    const inner = outsideDir(t);
    for (const name of inner.names)
      cpSync(join(inner.dir, name), join(outside.dir, linked, name), {
        preserveTimestamps: true,
      });
    mkdirSync(location, { recursive: true });
    symlinkSync(outside.dir, join(location, 'units'));
    await cache.removeOld();
    assert.deepEqual(readdirSync(join(outside.dir, linked)).sort(), inner.names.sort());
    assert.deepEqual(readdirSync(outside.dir).sort(), [...outside.names, linked].sort());
    assert.ok(failures.length > 0);
    assert.equal(await cache.writeList(id, ['lib/a.js']), null);
    assert.equal(existsSync(join(outside.dir, id)), false);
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
    const key = await cache.store(stored, reports, NAMES);
    assert.equal(key, cacheKey(stored));

    const lookupKey = cacheKey({ ...stored, tree: checkoutTree(second) });
    assert.equal(lookupKey, key);
    const entry = await cache.lookup(lookupKey, NAMES);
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
      'reports',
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
    const reportsDir = join(tempDir(t), 'unit');
    assert.equal(await cache.restore(entry, reportsDir), true);
    assert.deepEqual(readdirSync(reportsDir).sort(), ['coverage-1.lcov', 'junit.xml']);
    assert.equal(readFileSync(join(reportsDir, 'junit.xml'), 'utf8'), '<testsuites/>\n');
    assert.ok(Date.now() - statSync(entryJson).mtimeMs < DAY_MS);
    assert.deepEqual(failures, []);
  });

  test('of a unit holds the unit, is stored under the key it was given, and matches the schema', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, dir);
    const key = unitKey(
      unitId({
        project: 'p',
        stage: 'unit',
        unit: 'tests/a.test.js',
        mode: 'full',
      }),
      {
        tree: stored.tree,
      },
    );
    const identity = unitIdentity(stored, 'tests/a.test.js', {
      tree: stored.tree,
    });
    assert.equal(await cache.store({ ...stored, unit: 'tests/a.test.js', key }, reports, NAMES, identity), key);
    const entry = await cache.lookup(key, NAMES, identity);
    assert.equal(entry.unit, 'tests/a.test.js');
    assert.equal(entry.key, key);
    assert.deepEqual(await validateCacheEntry(entry), []);
    // A pass of a whole stage has no unit, and still matches.
    const stageEntry = await cache.lookup(await cache.store(stored, reports, NAMES), NAMES);
    assert.equal('unit' in stageEntry, false);
    assert.deepEqual(await validateCacheEntry(stageEntry), []);
    // An entry under another key is no pass of this one.
    const other = 'e'.repeat(64);
    cpSync(join(location, 'results', key), join(location, 'results', other), {
      recursive: true,
    });
    assert.equal(await cache.lookup(other, NAMES, identity), null);
    assert.equal(failures.length, 1);
    assert.match(failures[0].error.message, new RegExp(`its key is ${key}`));
  });

  // The identity of a pass of the unit `unit` of the stage of `stored`, with `more` (a tree).
  function unitIdentity(stored, unit, more = {}) {
    const { stage, mode, target, platform } = stored;
    return { stage, unit, mode, target, platform, ...more };
  }

  test('of a unit is found only by the identity of the pass that the caller asks for', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, dir);
    const unit = 'tests/a.test.js';
    const id = unitId({
      project: 'p',
      stage: 'unit',
      unit,
      mode: 'full',
      target: 'local',
      platform: 'linux/amd64',
    });
    const listKey = unitKey(id, {
      common: 'c'.repeat(64),
      files: [['lib/a.js', 'a'.repeat(40)]],
    });
    const treeKey = unitKey(id, { tree: stored.tree });
    const onList = unitIdentity(stored, unit);
    const onTree = unitIdentity(stored, unit, { tree: stored.tree });
    assert.equal(await cache.store({ ...stored, unit, key: listKey }, reports, NAMES, onList), listKey);
    assert.equal(await cache.store({ ...stored, unit, key: treeKey }, reports, NAMES, onTree), treeKey);
    assert.ok(await cache.lookup(listKey, NAMES, onList));
    assert.ok(await cache.lookup(treeKey, NAMES, onTree));
    assert.deepEqual(failures, []);
    // Each field of the entry that is not the one asked for: no pass, and a failure.
    const edits = [
      ['unit', 'tests/b.test.js'],
      ['stage', 'integration'],
      ['mode', 'fast'],
      ['target', 'y'],
      ['platform', 'x'],
    ];
    for (const [field, value] of edits) {
      for (const [key, identity] of [
        [listKey, onList],
        [treeKey, onTree],
      ]) {
        const before = readFileSync(join(location, 'results', key, 'entry.json'), 'utf8');
        editEntry(location, key, (entry) => {
          entry[field] = value;
        });
        failures.length = 0;
        assert.equal(await cache.lookup(key, NAMES, identity), null, `${field} under ${key}`);
        assert.match(failures[0].error.message, new RegExp(`its ${field} is "${value}"`));
        writeFileSync(join(location, 'results', key, 'entry.json'), before);
      }
    }
    // The tree of a pass under the tree's key.
    editEntry(location, treeKey, (entry) => {
      entry.tree = 'f'.repeat(40);
    });
    failures.length = 0;
    assert.equal(await cache.lookup(treeKey, NAMES, onTree), null);
    assert.equal(failures.length, 1);
    // A store of the pass replaces that entry, so the next lookup finds it.
    assert.equal(await cache.store({ ...stored, unit, key: treeKey }, reports, NAMES, onTree), treeKey);
    assert.equal((await cache.lookup(treeKey, NAMES, onTree)).tree, stored.tree);
    // The lookup of a whole stage takes no pass of a unit, also under the whole stage's key.
    const stageKey = cacheKey(stored);
    assert.equal(await cache.store(stored, reports, NAMES), stageKey);
    editEntry(location, stageKey, (entry) => {
      entry.unit = unit;
    });
    failures.length = 0;
    assert.equal(await cache.lookup(stageKey, NAMES), null);
    assert.match(failures[0].error.message, /its unit is "tests\/a\.test\.js", not none/);
    // And a store of the whole stage's pass replaces it.
    assert.equal(await cache.store(stored, reports, NAMES), stageKey);
    assert.equal('unit' in (await cache.lookup(stageKey, NAMES)), false);
  });

  test('of a unit is removed by the identity of the pass that the caller names, and else named by none', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, dir);
    const unit = 'tests/a.test.js';
    const id = unitId({
      project: 'p',
      stage: 'unit',
      unit,
      mode: 'full',
      target: 'local',
      platform: 'linux/amd64',
    });
    const treeKey = unitKey(id, { tree: stored.tree });
    const onTree = unitIdentity(stored, unit, { tree: stored.tree });
    const edits = [
      ['unit', 'other'],
      ['stage', 'integration'],
      ['mode', 'fast'],
      ['target', 'y'],
      ['platform', 'x'],
      ['tree', 'f'.repeat(40)],
    ];
    for (const [field, value] of edits) {
      assert.equal(await cache.store({ ...stored, unit, key: treeKey }, reports, NAMES, onTree), treeKey);
      editEntry(location, treeKey, (entry) => {
        entry[field] = value;
      });
      failures.length = 0;
      // The entry goes, and the removal names no pass: it is not the pass of the unit.
      assert.equal(await cache.remove(treeKey, onTree), null, field);
      assert.match(failures[0].error.message, new RegExp(`its ${field} is "${value}"`));
      assert.deepEqual(readdirSync(join(location, 'results')), [], field);
    }
    // The removal of a whole stage names no pass of a unit under the stage's key.
    const stageKey = await cache.store(stored, reports, NAMES);
    editEntry(location, stageKey, (entry) => {
      entry.unit = unit;
    });
    failures.length = 0;
    assert.equal(await cache.remove(stageKey), null);
    assert.equal(failures.length, 1);
    // The pass that the caller names is the one that the removal returns.
    assert.equal(await cache.store({ ...stored, unit, key: treeKey }, reports, NAMES, onTree), treeKey);
    assert.equal((await cache.remove(treeKey, onTree)).unit, unit);
  });

  test('a key with no entry finds nothing and reports nothing', async (t) => {
    const { cache, failures } = newCache(t);
    assert.equal(await cache.lookup(cacheKey({ tree: 'a', stage: 'unit', mode: 'full' }), NAMES), null);
    assert.deepEqual(failures, []);
  });

  test('an entry that does not parse is reported and finds nothing', async (t) => {
    const { cache, location, failures } = newCache(t);
    const key = cacheKey({ tree: 'a', stage: 'unit', mode: 'full' });
    mkdirSync(join(location, 'results', key), { recursive: true });
    writeFileSync(join(location, 'results', key, 'entry.json'), '{ not json');
    assert.equal(await cache.lookup(key, NAMES), null);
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
    ['no reports', (entry) => delete entry.reports],
    // A field that the key is made from, changed while the key stays.
    ['another tree', (entry) => (entry.tree = 'c'.repeat(40))],
    ['another stage', (entry) => (entry.stage = 'integration')],
    ['a stage that is never stored', (entry) => (entry.stage = 'setup')],
    ['another mode', (entry) => (entry.mode = 'fast')],
    ['another target', (entry) => (entry.target = 'ci')],
    ['another platform', (entry) => (entry.platform = null)],
    ['a flake of another stage', (entry) => (entry.flakes = [{ stage: 'e2e', id: 'a' }])],
    ['a quarantined test of another stage', (entry) => (entry.quarantined = [{ stage: 'e2e', id: 'a', bug: 'B-1' }])],
    ['a report named twice', (entry) => entry.reports.push(entry.reports[0])],
    // The reports of a pass of the stage: each one that it collects, and no other.
    ['no report listed', (entry) => (entry.reports = [])],
    [
      'only the coverage report listed',
      (entry) => (entry.reports = entry.reports.filter((r) => r.name !== 'junit.xml')),
    ],
    [
      'a report that the stage does not collect',
      (entry) => entry.reports.push({ ...entry.reports[0], name: 'other.xml' }),
    ],
    [
      "a first run's report of a stage that did not run again",
      (entry) => entry.reports.push({ ...entry.reports[0], name: 'junit.first.xml' }),
    ],
    // A result that no pass of the stage has.
    ['an exit code of null', (entry) => (entry.result.exit_code = null)],
    ['a failed command and no quarantined test', (entry) => (entry.result.exit_code = 4)],
    ['a flake of a stage that did not run again', (entry) => (entry.flakes = [{ stage: 'unit', id: 'a' }])],
    ['a finished time that is no real time', (entry) => (entry.finished = '2026-02-31T00:00:00.000Z')],
  ];
  for (const [name, change] of broken) {
    test(`an entry with ${name} is reported, finds nothing, and the next store replaces it`, async (t) => {
      const { cache, location, failures } = newCache(t);
      const { pass: stored, reports } = pass(t, repo(t));
      const key = await cache.store(stored, reports, NAMES);
      const entryJson = join(location, 'results', key, 'entry.json');
      const entry = JSON.parse(readFileSync(entryJson, 'utf8'));
      change(entry);
      writeFileSync(entryJson, JSON.stringify(entry));
      assert.equal(await cache.lookup(key, NAMES), null);
      assert.equal(failures.length, 1);
      assert.match(failures[0].error.message, new RegExp(`^not a ${CACHE_SCHEMA} entry of key ${key}: `));
      assert.equal(await cache.store(stored, reports, NAMES), key);
      assert.deepEqual(readdirSync(join(location, 'results')), [key]);
      assert.equal((await cache.lookup(key, NAMES)).commit, stored.commit);
      assert.equal(failures.length, 1);
    });
  }

  test('of a stage that the cache never stores finds nothing, also under its own key', async (t) => {
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, repo(t), 'setup');
    const key = await cache.store(stored, reports, NAMES);
    assert.equal(key, cacheKey(stored));
    assert.ok(existsSync(join(location, 'results', key)));
    assert.equal(await cache.lookup(key, NAMES), null);
    assert.match(failures[0].error.message, /the cache stores no pass of the stage setup/);
  });

  test('a lint or typecheck pass exits 0; a test stage may exit otherwise, through a quarantined test', async (t) => {
    const dir = repo(t);
    const quarantined = (stage) => [{ stage, id: 'a', bug: 'B-1' }];
    for (const [stage, change, found] of [
      ['lint', (entry) => (entry.result.exit_code = 4), false],
      ['typecheck', (entry) => (entry.result.exit_code = 1), false],
      ['unit', (entry) => (entry.result.exit_code = 4), false],
      [
        'unit',
        (entry) =>
          Object.assign(entry, {
            result: { ...entry.result, exit_code: 4 },
            quarantined: quarantined('unit'),
          }),
        true,
      ],
      [
        'e2e',
        (entry) =>
          Object.assign(entry, {
            result: { ...entry.result, exit_code: 1 },
            quarantined: quarantined('e2e'),
          }),
        true,
      ],
      // A flake failed and then passed in a rerun.
      [
        'unit',
        (entry) =>
          Object.assign(entry, {
            result: { ...entry.result, reran: true },
            flakes: [{ stage: 'unit', id: 'a' }],
          }),
        true,
      ],
    ]) {
      const { cache, location } = newCache(t);
      const { pass: stored, reports } = pass(t, dir, stage);
      const names = reports ? NAMES : NO_REPORTS;
      const key = await cache.store(stored, reports, names);
      editEntry(location, key, change);
      assert.equal((await cache.lookup(key, names)) !== null, found, `${stage}: ${change}`);
    }
  });

  test("a stage that ran again may keep its first run's JUnit report", async (t) => {
    const { cache, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, repo(t));
    writeFileSync(join(reports, 'junit.first.xml'), '<testsuites/>\n');
    const key = await cache.store({ ...stored, result: { ...stored.result, reran: true } }, reports, NAMES);
    const reportsDir = join(tempDir(t), 'unit');
    assert.equal(await cache.restore(await cache.lookup(key, NAMES), reportsDir), true);
    assert.deepEqual(readdirSync(reportsDir).sort(), ['coverage-1.lcov', 'junit.first.xml', 'junit.xml']);
    assert.deepEqual(failures, []);
  });

  // Damage under the key's name: the wrong kind of file in a place of the entry.
  const wrongFiles = [
    [
      'a directory as entry.json',
      (dir) => {
        rmSync(join(dir, 'entry.json'));
        mkdirSync(join(dir, 'entry.json'));
      },
    ],
    [
      'a file in place of reports/',
      (dir) => {
        rmSync(join(dir, 'reports'), { recursive: true });
        writeFileSync(join(dir, 'reports'), 'x\n');
      },
    ],
    [
      "a file under the key's name",
      (dir) => {
        rmSync(dir, { recursive: true });
        writeFileSync(dir, 'x\n');
      },
    ],
  ];
  for (const [name, damage] of wrongFiles) {
    test(`with ${name} restores nothing, and the next store repairs it for the next lookup`, async (t) => {
      const { cache, location, failures } = newCache(t);
      const { pass: stored, reports } = pass(t, repo(t));
      const key = await cache.store(stored, reports, NAMES);
      damage(join(location, 'results', key));
      const found = await cache.lookup(key, NAMES);
      if (found) assert.equal(await cache.restore(found, join(tempDir(t), 'unit')), false);
      assert.equal(failures.length, 1);
      assert.equal(await cache.store(stored, reports, NAMES), key);
      const repaired = await cache.lookup(key, NAMES);
      assert.equal(await cache.restore(repaired, join(tempDir(t), 'unit')), true);
      assert.deepEqual(readdirSync(join(location, 'results')), [key]);
      assert.equal(failures.length, 1);
    });
  }

  // A report of the entry that is gone or differs from the one entry.json names.
  const damaged = [
    ['a missing report', (reports) => rmSync(join(reports, 'coverage-1.lcov'))],
    ['a changed report', (reports) => writeFileSync(join(reports, 'junit.xml'), '<testsuites><x/></testsuites>\n')],
    ['no reports directory', (reports) => rmSync(reports, { recursive: true })],
    [
      'a report that the run may not read',
      (reports) => {
        chmodSync(join(reports, 'junit.xml'), 0o000);
        // A process that may read any file, such as root, reads it all the same.
        try {
          readFileSync(join(reports, 'junit.xml'));
          writeFileSync(join(reports, 'junit.xml'), '<testsuites><x/></testsuites>\n');
        } catch {
          // The mode holds.
        }
      },
    ],
    [
      'a report that is a symbolic link',
      (reports) => {
        writeFileSync(join(reports, '..', 'elsewhere.xml'), '<testsuites/>\n');
        rmSync(join(reports, 'junit.xml'));
        symlinkSync(join(reports, '..', 'elsewhere.xml'), join(reports, 'junit.xml'));
      },
    ],
  ];
  for (const [name, damage] of damaged) {
    test(`with ${name} restores nothing, and the next store repairs it for the next restore`, async (t) => {
      const { cache, location, failures } = newCache(t);
      const { pass: stored, reports } = pass(t, repo(t));
      const key = await cache.store(stored, reports, NAMES);
      damage(join(location, 'results', key, 'reports'));
      const entry = await cache.lookup(key, NAMES);
      const reportsDir = join(tempDir(t), 'unit');
      assert.equal(await cache.restore(entry, reportsDir), false);
      assert.equal(failures.length, 1);
      // A restore that fails leaves nothing where the stage puts its reports, and nothing beside it.
      assert.deepEqual(readdirSync(join(reportsDir, '..')), []);
      // The stage runs, and its store replaces the damaged entry.
      assert.equal(await cache.store(stored, reports, NAMES), key);
      const repaired = await cache.lookup(key, NAMES);
      assert.equal(await cache.restore(repaired, reportsDir), true);
      assert.deepEqual(readdirSync(reportsDir).sort(), ['coverage-1.lcov', 'junit.xml']);
      assert.equal(readFileSync(join(reportsDir, 'junit.xml'), 'utf8'), '<testsuites/>\n');
      assert.equal(failures.length, 1);
    });
  }
});

describe('runs that use one key at the same time', () => {
  test('a restore takes the reports of the entry that its lookup read, or none', async (t) => {
    const dir = repo(t);
    const { cache, failures } = newCache(t);
    const first = pass(t, dir);
    const key = await cache.store(first.pass, first.reports, NAMES);
    const read = await cache.lookup(key, NAMES);
    // Another run removes the entry and stores another pass of the key, with other reports.
    assert.equal((await cache.remove(key)).commit, first.pass.commit);
    const second = pass(t, dir);
    second.pass.commit = 'f'.repeat(40);
    writeFileSync(join(second.reports, 'junit.xml'), '<testsuites name="second"/>\n');
    assert.equal(await cache.store(second.pass, second.reports, NAMES), key);
    // Another run replaced the entry: no fault of the cache.
    assert.equal(await cache.restore(read, join(tempDir(t), 'unit')), false);
    assert.deepEqual(failures, []);
    const reportsDir = join(tempDir(t), 'unit');
    assert.equal(await cache.restore(await cache.lookup(key, NAMES), reportsDir), true);
    assert.equal(readFileSync(join(reportsDir, 'junit.xml'), 'utf8'), '<testsuites name="second"/>\n');
  });

  test('a restore marks only the entry that its lookup read: none after a removal or a replacement', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    // A lint pass has no report, so no report content tells the entries apart.
    const first = pass(t, dir, 'lint');
    const key = await cache.store(first.pass, first.reports, NO_REPORTS);
    const read = await cache.lookup(key, NO_REPORTS);
    // Another run contradicts the pass and removes it.
    await cache.remove(key);
    assert.equal(await cache.restore(read, join(tempDir(t), 'lint')), false);
    assert.equal(existsSync(join(location, 'results', key)), false);
    // A third run stores another pass of the key.
    await cache.store({ ...first.pass, commit: 'f'.repeat(40) }, null, NO_REPORTS);
    const entryJson = join(location, 'results', key, 'entry.json');
    const old = new Date(Date.now() - 5 * DAY_MS);
    utimesSync(entryJson, old, old);
    assert.equal(await cache.restore(read, join(tempDir(t), 'lint')), false);
    assert.ok(Date.now() - statSync(entryJson).mtimeMs > DAY_MS, "the replacement's time was set");
    assert.deepEqual(failures, []);
  });

  test('a removal returns the pass that it removed, which another run may have stored after a lookup', async (t) => {
    const dir = repo(t);
    const { cache, failures } = newCache(t);
    const first = pass(t, dir);
    const key = await cache.store(first.pass, first.reports, NAMES);
    await cache.remove(key);
    const second = pass(t, dir);
    second.pass.commit = 'f'.repeat(40);
    await cache.store(second.pass, second.reports, NAMES);
    assert.equal((await cache.remove(key)).commit, second.pass.commit);
    assert.equal(await cache.remove(key), null);
    assert.deepEqual(failures, []);
  });

  test('stores that repair an unusable entry at once keep the first whole replacement', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const base = pass(t, dir);
    const key = await cache.store(base.pass, base.reports, NAMES);
    writeFileSync(join(location, 'results', key, 'entry.json'), '{ not json');
    const seen = [];
    const commits = Array.from({ length: 9 }, (_, index) => String(index + 1).repeat(40));
    const results = await Promise.all(
      commits.map(async (commit) => {
        const stored = await cache.store({ ...base.pass, commit }, base.reports, NAMES);
        // What the key holds as soon as this store returns.
        seen.push((await cache.lookup(key, NAMES)).commit);
        return stored;
      }),
    );
    assert.deepEqual(new Set(results), new Set([key]));
    assert.equal(new Set(seen).size, 1, `the key held ${[...new Set(seen)].join(', ')}`);
    assert.deepEqual(readdirSync(join(location, 'results')), [key]);
    assert.deepEqual(failures, []);
  });
});

describe("a change that its caller's allowed() stops", () => {
  // Holds the cache's lock at `location` in this process; resolves to a
  // function that frees it.
  async function holdLock(location) {
    mkdirSync(location, { recursive: true });
    let release;
    let held;
    const taken = new Promise((resolve) => {
      held = resolve;
    });
    const done = withFileLock(join(location, 'lock'), () => {
      held();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    await taken;
    return async () => {
      release();
      await done;
    };
  }

  test('changes nothing when allowed() turns false while it waits for the lock', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const first = pass(t, dir);
    const key = await cache.store(first.pass, first.reports, NAMES);
    const entry = await cache.lookup(key, NAMES);
    const entryJson = join(location, 'results', key, 'entry.json');
    const old = new Date(Date.now() - 5 * DAY_MS);
    utimesSync(entryJson, old, old);
    const id = unitId({ project: 'p', stage: 'unit', unit: 'a', mode: 'full' });
    let checkout = 'unchanged';
    const allowed = () => checkout === 'unchanged';
    let release = await holdLock(location);
    const waiting = [
      cache.remove(key, undefined, allowed),
      cache.restore(entry, join(tempDir(t), 'unit'), allowed),
      cache.writeList(id, ['lib/a.js'], allowed),
    ];
    // The checkout changes while each one waits for the lock.
    checkout = 'changed';
    await release();
    assert.deepEqual(await Promise.all(waiting), [null, false, null]);
    assert.equal((await cache.lookup(key, NAMES)).commit, first.pass.commit);
    assert.ok(Date.now() - statSync(entryJson).mtimeMs > DAY_MS, 'the restore marked the entry as used');
    assert.deepEqual(await cache.lists(id), []);
    // A store that replaces an unusable entry takes the lock: it replaces
    // nothing when the checkout changes while it waits.
    writeFileSync(entryJson, '{ not json');
    checkout = 'unchanged';
    release = await holdLock(location);
    const storing = cache.store({ ...first.pass, commit: 'f'.repeat(40) }, first.reports, NAMES, undefined, allowed);
    await new Promise((resolve) => setTimeout(resolve, 200));
    checkout = 'changed';
    await release();
    assert.equal(await storing, null);
    assert.equal(readFileSync(entryJson, 'utf8'), '{ not json');
    // A store into a free key changes nothing either once allowed() is false.
    assert.equal(
      await cache.store({ ...first.pass, stage: 'integration' }, first.reports, NAMES, undefined, allowed),
      null,
    );
    assert.equal(existsSync(join(location, 'results', cacheKey({ ...first.pass, stage: 'integration' }))), false);
    assert.deepEqual(failures, []);
  });
});

describe('a kernel lock', () => {
  const LOCK_MODULE = new URL('../lib/file-lock.mjs', import.meta.url).href;
  // A process of its own that takes the lock, prints "held", and keeps it
  // until it exits after `holdMs`, or until it is killed.
  function holder(lock, holdMs) {
    const script =
      `const { withFileLock } = await import(${JSON.stringify(LOCK_MODULE)});` +
      `await withFileLock(${JSON.stringify(lock)}, async () => {` +
      `console.log('held'); await new Promise((r) => setTimeout(r, ${holdMs}));` +
      `console.log('leaving', Date.now()); });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise((resolve) => child.once('exit', () => resolve(Date.now())));
    let output = '';
    child.stdout.on('data', (data) => {
      output += data.toString();
    });
    const held = new Promise((resolve, reject) => {
      child.stdout.on('data', () => output.includes('held') && resolve());
      child.once('exit', () => reject(new Error('the holder ended before it took the lock')));
    });
    // The time at which the holder was about to give the lock up: the lock
    // is free before the process exits, so a second holder may come in
    // between the two.
    const left = exited.then(() => Number(/leaving (\d+)/.exec(output)?.[1]));
    return { child, held, exited, left };
  }

  test('lets one holder in at a time in one process, and keeps the lock file', async (t) => {
    const lock = join(tempDir(t), 'lock');
    const order = [];
    const hold = (name) =>
      withFileLock(lock, async () => {
        order.push(`${name} in`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push(`${name} out`);
      });
    await Promise.all([hold('a'), hold('b')]);
    assert.deepEqual(
      order.map((step) => step.split(' ')[1]),
      ['in', 'out', 'in', 'out'],
    );
    assert.equal(existsSync(lock), true);
  });

  test('waits for a live holder in another process, however old its lock file is', async (t) => {
    const lock = join(tempDir(t), 'lock');
    const { held, left } = holder(lock, 1500);
    await held;
    // An old lock file says nothing about whether the lock is held.
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const entered = await withFileLock(lock, async () => Date.now());
    assert.ok(entered >= (await left), 'the second holder came in before the first one ended');
    assert.equal(existsSync(lock), true);
  });

  test('is free at once when its holder is killed', async (t) => {
    const lock = join(tempDir(t), 'lock');
    const { child, held, exited } = holder(lock, 60_000);
    await held;
    child.kill('SIGKILL');
    await exited;
    const started = Date.now();
    assert.equal(await withFileLock(lock, async () => 'held'), 'held');
    assert.ok(Date.now() - started < 2000, 'the lock of a killed holder was not free at once');
  });
});

describe('a store', () => {
  test('keeps the first entry of a key and leaves no other directory', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const first = pass(t, dir);
    const key = await cache.store(first.pass, first.reports, NAMES);
    const second = pass(t, dir);
    second.pass.commit = 'f'.repeat(40);
    assert.equal(await cache.store(second.pass, second.reports, NAMES), key);
    assert.deepEqual(readdirSync(join(location, 'results')), [key]);
    assert.equal((await cache.lookup(key, NAMES)).commit, first.pass.commit);
    assert.deepEqual(failures, []);
  });

  test('that fails leaves no partly written entry under the key', async (t) => {
    const dir = repo(t);
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, dir);
    // A directory among the reports cannot be read as a report.
    mkdirSync(join(reports, 'junit-2.xml'));
    assert.equal(await cache.store(stored, reports, NAMES), null);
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
      const key = await cache.store({ ...rest, ...missing }, reports, NAMES);
      assert.equal(
        key,
        cacheKey({
          tree: rest.tree,
          stage: rest.stage,
          mode: rest.mode,
          target: null,
          platform: null,
        }),
      );
      const entry = await cache.lookup(key, NAMES);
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
    assert.equal(await cache.store(stored, reports, NAMES), key);
    assert.equal((await cache.lookup(key, NAMES)).commit, stored.commit);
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
      keys.push(await cache.store(stored, reports, NAMES));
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
    const key = await cache.store(stored, reports, NAMES);
    const results = join(location, 'results');
    const old = new Date(Date.now() - 11 * DAY_MS);
    utimesSync(join(results, key, 'entry.json'), old, old);
    // A removal that cannot delete the reports stops part way. The key's name
    // is already free, and what is left is an unfinished directory.
    chmodSync(join(results, key, 'reports'), 0o500);
    try {
      // A process that may change any directory, such as root, ignores the mode.
      try {
        writeFileSync(join(results, key, 'reports', 'probe'), '');
        return t.skip('this process can write to a directory of mode 0500');
      } catch {
        // The mode holds: the removal fails part way.
      }
      await cache.removeOld();
      assert.equal(failures.length, 1);
      const left = readdirSync(results);
      assert.equal(left.length, 1);
      assert.ok(left[0].startsWith('.tmp-'), left[0]);
      assert.equal(await cache.store(stored, reports, NAMES), key);
      assert.equal((await cache.lookup(key, NAMES)).commit, stored.commit);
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
      keys.push(await cache.store(stored, reports, NAMES));
    }
    assert.equal((await cache.remove(keys[0])).key, keys[0]);
    assert.equal(await cache.lookup(keys[0], NAMES), null);
    assert.deepEqual(readdirSync(join(location, 'results')), [keys[1]]);
    assert.equal(await cache.remove(keys[0]), null);
    assert.deepEqual(failures, []);
  });

  // An entry.json that the removal cannot read: the removal goes on, and reports it.
  const unreadable = [
    ['that does not parse', (entryJson) => writeFileSync(entryJson, '{ not json')],
    [
      'of another key',
      (entryJson) => writeFileSync(entryJson, readFileSync(entryJson, 'utf8').replace(/"key": "./, '"key": "0')),
    ],
    [
      'that is a directory',
      (entryJson) => {
        rmSync(entryJson);
        mkdirSync(entryJson);
      },
    ],
    ['that the run may not read', (entryJson) => chmodSync(entryJson, 0o000)],
  ];
  for (const [name, damage] of unreadable) {
    test(`of one key with an entry.json ${name} removes the entry and reports the failure`, async (t) => {
      const { cache, location, failures } = newCache(t);
      const { pass: stored, reports } = pass(t, repo(t));
      const key = await cache.store(stored, reports, NAMES);
      const entryJson = join(location, 'results', key, 'entry.json');
      damage(entryJson);
      if (name === 'that the run may not read') {
        // A process that may read any file, such as root, reads it all the same.
        try {
          readFileSync(entryJson);
          return t.skip('this process can read a file of mode 0000');
        } catch {
          // The mode holds.
        }
      }
      assert.equal(await cache.remove(key), null);
      assert.equal(failures.length, 1);
      assert.equal(failures[0].path, entryJson);
      assert.deepEqual(readdirSync(join(location, 'results')), []);
    });
  }

  test('of one key with no entry.json removes the directory and reports nothing', async (t) => {
    const { cache, location, failures } = newCache(t);
    const { pass: stored, reports } = pass(t, repo(t));
    const key = await cache.store(stored, reports, NAMES);
    rmSync(join(location, 'results', key, 'entry.json'));
    assert.equal(await cache.remove(key), null);
    assert.deepEqual(failures, []);
    assert.deepEqual(readdirSync(join(location, 'results')), []);
  });

  test("removes an old file under a key's name", async (t) => {
    const { cache, location, failures } = newCache(t, { keepDays: 10 });
    const key = cacheKey({ tree: 'a'.repeat(40), stage: 'unit', mode: 'full' });
    mkdirSync(join(location, 'results'), { recursive: true });
    writeFileSync(join(location, 'results', key), 'x\n');
    await cache.removeOld();
    assert.deepEqual(readdirSync(join(location, 'results')), []);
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

    assert.equal(await cache.lookup(key, NAMES), null);
    const entry = {
      key,
      reports: [{ name: 'junit.xml', sha256: '0'.repeat(64) }],
    };
    assert.equal(await cache.restore(entry, join(tempDir(t), 'reports')), false);
    assert.equal(await cache.store(stored, reports, NAMES), null);
    const id = unitId({ project: 'p', stage: 'unit', unit: 'a', mode: 'full' });
    assert.deepEqual(await cache.lists(id), []);
    assert.equal(await cache.writeList(id, ['a.js']), null);
    // One failure for the entries and one for the lists.
    await cache.removeOld();
    assert.equal(await cache.remove(key), false);
    assert.equal(failures.length, 8);
    for (const failure of failures) {
      assert.ok(failure.path.startsWith(location), failure.path);
      assert.ok(failure.error instanceof Error);
    }
    assert.equal(existsSync(join(location, 'results')), false);
  });
});
