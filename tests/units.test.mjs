// lib/units.mjs: the pool that runs the units of a stage a few at a time, the
// classes of a tree's files for the units' keys, and a unit's inputs file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, test } from 'node:test';

import { validateInputs } from '../lib/schemas.mjs';
import { inPool, readInputsFile, unitFiles } from '../lib/units.mjs';
import { tempDir } from './temp-dir.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
}

// A repo with `files` committed; returns its directory and its tree.
function repo(t, files) {
  const dir = tempDir(t, 'ci-cd-units-');
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'files');
  return { dir, tree: git(dir, 'rev-parse', 'HEAD^{tree}') };
}

// The files of a repo whose .ci-cd.json is in app/.
const FILES = {
  'README.md': 'outside\n',
  'app/.ci-cd.json': '{}\n',
  'app/ci/quarantine.json': '{}\n',
  'app/deps.lock': 'lock\n',
  'app/lib/a.js': 'a\n',
  'app/lib/b.js': 'b\n',
  'app/lib/notes.md': 'notes\n',
  'app/docs/guide.md': 'guide\n',
  'app/data.txt': 'data\n',
};
const UNITS = { discovered: ['**/*.js'], ignored: ['**/*.md'] };
const FIXED = ['.ci-cd.json', 'ci/quarantine.json', 'deps.lock'];

// unitFiles of the tree of `files`, from app/.
function filesOf(t, files, units = UNITS) {
  const { dir, tree } = repo(t, files);
  return { dir, files: unitFiles(join(dir, 'app'), tree, units, FIXED) };
}

describe('unitFiles', () => {
  test('a change to a discovered or an ignored file keeps the common hash', (t) => {
    const { files } = filesOf(t, FILES);
    for (const name of ['app/lib/a.js', 'app/lib/notes.md', 'app/docs/guide.md']) {
      assert.equal(filesOf(t, { ...FILES, [name]: 'changed\n' }).files.common, files.common, name);
    }
  });

  test('a change to a common file changes the common hash', (t) => {
    const { files } = filesOf(t, FILES);
    // A file that matches neither list, the fixed files, and a file outside the directory of .ci-cd.json.
    for (const name of ['app/data.txt', 'app/.ci-cd.json', 'app/ci/quarantine.json', 'app/deps.lock', 'README.md']) {
      assert.notEqual(filesOf(t, { ...FILES, [name]: 'changed\n' }).files.common, files.common, name);
    }
  });

  test('a fixed file that matches discovered is common', (t) => {
    const units = { discovered: ['**/*.lock'], ignored: [] };
    const { files } = filesOf(t, FILES, units);
    assert.notEqual(filesOf(t, { ...FILES, 'app/deps.lock': 'changed\n' }, units).files.common, files.common);
  });

  test('an added, a deleted or a renamed discovered file changes the common hash; an ignored one does not', (t) => {
    const { files } = filesOf(t, FILES);
    const { 'app/lib/b.js': b, ...withoutB } = FILES;
    assert.notEqual(filesOf(t, { ...FILES, 'app/lib/c.js': 'c\n' }).files.common, files.common);
    assert.notEqual(filesOf(t, withoutB).files.common, files.common);
    assert.notEqual(filesOf(t, { ...withoutB, 'app/lib/c.js': b }).files.common, files.common);
    assert.equal(filesOf(t, { ...FILES, 'app/docs/more.md': 'more\n' }).files.common, files.common);
  });

  test('a file outside the directory of .ci-cd.json stays common whatever the pathspecs match', (t) => {
    const outside = { ...FILES, 'shared/util.js': 'util\n' };
    const pathspecs = ['../shared/*.js', ':(top)**/*.js', ':/**/*.js', '../**'];
    for (const units of pathspecs.flatMap((spec) => [
      { discovered: [spec], ignored: [] },
      { discovered: [], ignored: [spec] },
    ])) {
      const { files } = filesOf(t, outside, units);
      const changed = filesOf(t, { ...outside, 'shared/util.js': 'changed\n' }, units).files;
      assert.notEqual(changed.common, files.common, JSON.stringify(units));
    }
  });

  test('a path that starts with a space keeps its class, also as the first path that git lists', (t) => {
    // .ci-cd.json at the top, so the path that git lists first is ' first.md' or ' first.js'.
    const files = { '.ci-cd.json': '{}\n', ' first.md': 'a\n', 'first.md': 'b\n', ' first.js': 'c\n', 'lib.js': 'd\n' };
    const common = (changed, units) => {
      const { dir, tree } = repo(t, { ...files, ...changed });
      return unitFiles(dir, tree, units, ['.ci-cd.json']).common;
    };
    for (const units of [
      { discovered: [], ignored: ['**/*.md'] },
      { discovered: ['**/*.js'], ignored: [] },
    ]) {
      const name = units.ignored.length > 0 ? ' first.md' : ' first.js';
      assert.equal(common({ [name]: 'changed\n' }, units), common({}, units), JSON.stringify(units));
    }
  });

  test('no pathspec matches no file', (t) => {
    const { files } = filesOf(t, FILES, { discovered: [], ignored: [] });
    assert.notEqual(
      filesOf(t, { ...FILES, 'app/lib/a.js': 'changed\n' }, { discovered: [], ignored: [] }).files.common,
      files.common,
    );
  });

  test('tracked keeps the tracked paths, each once, from the directory of .ci-cd.json', (t) => {
    const { dir, files } = filesOf(t, FILES);
    const app = join(dir, 'app');
    assert.deepEqual(
      files.tracked([
        'lib/b.js',
        join(app, 'lib/a.js'),
        './lib/a.js',
        'lib/missing.js',
        '../README.md',
        '/elsewhere/x.js',
      ]),
      ['../README.md', 'lib/a.js', 'lib/b.js'],
    );
  });

  test("hashOf gives git's hash of a file of the tree, and null for a file it does not hold", (t) => {
    const { dir, files } = filesOf(t, FILES);
    assert.equal(files.hashOf('lib/a.js'), git(dir, 'rev-parse', 'HEAD:app/lib/a.js'));
    assert.equal(files.hashOf('../README.md'), git(dir, 'rev-parse', 'HEAD:README.md'));
    assert.equal(files.hashOf('lib/missing.js'), null);
  });

  test('throws when git cannot read the tree', (t) => {
    const { dir } = repo(t, FILES);
    assert.throws(() => unitFiles(join(dir, 'app'), 'f'.repeat(40), UNITS, FIXED), /git ls-tree/);
  });
});

describe('the inputs file', () => {
  test('the schema takes the example of the README, and refuses a file without files', async () => {
    assert.deepEqual(
      await validateInputs({ schema: 'ci-cd-inputs/v1', files: ['lib/a.js', '/abs/path/to/repo/lib/b.js'] }),
      [],
    );
    assert.deepEqual(await validateInputs({ schema: 'ci-cd-inputs/v1' }), [
      'files: is required: an inputs file holds schema and files',
    ]);
    assert.notDeepEqual(await validateInputs({ schema: 'ci-cd-inputs/v1', files: [], other: 1 }), []);
  });

  test('readInputsFile gives the files, or the problem', async (t) => {
    const dir = tempDir(t, 'ci-cd-inputs-');
    const at = (name, text) => {
      writeFileSync(join(dir, name), text);
      return readInputsFile(join(dir, name));
    };
    assert.deepEqual(await at('good.json', '{"schema":"ci-cd-inputs/v1","files":["a.js"]}'), { files: ['a.js'] });
    assert.deepEqual(await readInputsFile(join(dir, 'none.json')), { problem: 'it wrote no inputs file' });
    assert.match((await at('bad.json', 'not json')).problem, /^its inputs file is not JSON: /);
    assert.match((await at('invalid.json', '{"schema":"ci-cd-inputs/v1"}')).problem, /^its inputs file is not valid: /);
  });
});

describe('inPool', () => {
  test('runs every item, at most size at the same time', async () => {
    let running = 0;
    let most = 0;
    const done = [];
    await inPool([0, 1, 2, 3, 4], 2, async (item) => {
      most = Math.max(most, ++running);
      await sleep(5);
      running--;
      done.push(item);
    });
    assert.deepEqual(done.toSorted(), [0, 1, 2, 3, 4]);
    assert.equal(most, 2);
  });

  test('after an error, starts no item, waits for the items that run, and throws that error', async () => {
    const started = [];
    const ended = [];
    const pool = inPool([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      if (item === 0) {
        await sleep(10);
        throw new Error('item 0 failed');
      }
      await sleep(50);
      ended.push(item);
    });
    await assert.rejects(pool, { message: 'item 0 failed' });
    assert.deepEqual(started, [0, 1]);
    assert.deepEqual(ended, [1], 'the pool must wait for the item that runs');
  });

  test('throws the first error when two items fail', async () => {
    const pool = inPool([0, 1], 2, async (item) => {
      await sleep(item === 0 ? 30 : 5);
      throw new Error(`item ${item} failed`);
    });
    await assert.rejects(pool, { message: 'item 1 failed' });
  });
});
