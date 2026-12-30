// lib/units.mjs: the pool that runs the units of a stage a few at a time, the
// classes of a tree's files for the units' keys, and a unit's inputs file.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, test } from 'node:test';

import { validateInputs } from '../lib/schemas.mjs';
import { inPool, listUnits, readInputsFile, runUnit, unitFiles } from '../lib/units.mjs';
import { git, repo as gitRepo } from './git-repo.mjs';
import { tempDir } from './temp-dir.mjs';

// A repo with `files` committed; returns its directory and its tree.
function repo(t, files) {
  const dir = gitRepo(t, files, 'ci-cd-units-');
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

// unitFiles of the tree of `files`, from app/. `change`, when given, changes
// the checkout at its directory before the commit: a link, a mode, a name.
function filesOf(t, files, units = UNITS, change = null) {
  const { dir } = repo(t, files);
  if (change) {
    change(dir);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'change');
  }
  const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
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
    const files = {
      '.ci-cd.json': '{}\n',
      ' first.md': 'a\n',
      'first.md': 'b\n',
      ' first.js': 'c\n',
      'lib.js': 'd\n',
    };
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

  test("hashOf gives the mode and git's hash of a file of the tree, and null for a file it does not hold", (t) => {
    const { dir, files } = filesOf(t, FILES);
    assert.equal(files.hashOf('lib/a.js'), `100644 ${git(dir, 'rev-parse', 'HEAD:app/lib/a.js')}`);
    assert.equal(files.hashOf('../README.md'), `100644 ${git(dir, 'rev-parse', 'HEAD:README.md')}`);
    assert.equal(files.hashOf('lib/missing.js'), null);
  });

  test('a change of the executable bit alone changes the common hash, or the hash of a discovered file', (t) => {
    const { files } = filesOf(t, FILES);
    const executable = (name) => filesOf(t, FILES, UNITS, (dir) => chmodSync(join(dir, name), 0o755)).files;
    for (const name of ['app/data.txt', 'app/deps.lock']) {
      assert.notEqual(executable(name).common, files.common, name);
    }
    const discovered = executable('app/lib/a.js');
    assert.equal(discovered.common, files.common);
    assert.notEqual(discovered.hashOf('lib/a.js'), files.hashOf('lib/a.js'));
    assert.match(discovered.hashOf('lib/a.js'), /^100755 /);
  });

  test('a change to the target of a fixed file that is a link changes the common hash, also through a linked directory', (t) => {
    // The quarantine list is a link to an ignored file. The lockfile is a link
    // to a file in a linked directory whose files are ignored.
    const units = { discovered: ['**/*.js'], ignored: ['**/*.md', 'real/**'] };
    const { 'app/ci/quarantine.json': quarantine, 'app/deps.lock': lock, ...rest } = FILES;
    const common = (notes, locked) =>
      filesOf(t, { ...rest, 'app/lib/notes.md': notes, 'app/real/deps.lock': locked }, units, (dir) => {
        mkdirSync(join(dir, 'app/ci'));
        symlinkSync('../lib/notes.md', join(dir, 'app/ci/quarantine.json'));
        symlinkSync('real', join(dir, 'app/linked'));
        symlinkSync('linked/deps.lock', join(dir, 'app/deps.lock'));
      }).files.common;
    const before = common(quarantine, lock);
    assert.notEqual(common('changed\n', lock), before, 'the target of a linked file');
    assert.notEqual(common(quarantine, 'changed\n'), before, 'the target through a linked directory');
  });

  test('tracked adds the tracked links on the way to a file, and the file they reach', (t) => {
    const { files } = filesOf(t, FILES, UNITS, (dir) => {
      symlinkSync('a.js', join(dir, 'app/lib/link.js'));
      symlinkSync('lib', join(dir, 'app/dir'));
    });
    assert.deepEqual(files.tracked(['lib/link.js']), ['lib/a.js', 'lib/link.js']);
    assert.deepEqual(files.tracked(['dir/link.js']), ['dir', 'lib/a.js', 'lib/link.js']);
    assert.deepEqual(files.tracked(['dir/b.js']), ['dir', 'lib/b.js']);
  });

  test('with inputs.recorder, a tracked symbolic link is common whatever the pathspecs match', (t) => {
    // lib/link.js matches discovered and lib/link.md matches ignored. Each
    // commit after the first changes where one link points, adds one or deletes one.
    const links = (targets) => (dir) => {
      for (const [name, target] of Object.entries(targets)) symlinkSync(target, join(dir, 'app/lib', name));
    };
    const commits = {
      'a discovered link points elsewhere': { 'link.js': 'b.js', 'link.md': 'notes.md' },
      'an ignored link points elsewhere': { 'link.js': 'a.js', 'link.md': '../docs/guide.md' },
      'a discovered link is added': { 'link.js': 'a.js', 'link.md': 'notes.md', 'more.js': 'b.js' },
      'an ignored link is added': { 'link.js': 'a.js', 'link.md': 'notes.md', 'more.md': 'notes.md' },
      'a discovered link is deleted': { 'link.md': 'notes.md' },
      'an ignored link is deleted': { 'link.js': 'a.js' },
    };
    const common = (units, targets) => filesOf(t, FILES, units, links(targets)).files.common;
    const recorder = { ...UNITS, inputs: { recorder: true, file: 'inputs.json' } };
    const before = common(recorder, { 'link.js': 'a.js', 'link.md': 'notes.md' });
    for (const [name, targets] of Object.entries(commits)) {
      assert.notEqual(common(recorder, targets), before, name);
    }
    // Without recorder, a link is in the class that its name matches: a change
    // of its target keeps the common hash, and only the names of the discovered
    // files are common.
    const plain = { ...UNITS, inputs: { file: 'inputs.json' } };
    const plainBefore = common(plain, { 'link.js': 'a.js', 'link.md': 'notes.md' });
    for (const [name, targets] of Object.entries(commits)) {
      const changes = name.startsWith('a discovered link is ');
      (changes ? assert.notEqual : assert.equal)(common(plain, targets), plainBefore, name);
    }
  });

  test('throws when a path of the tree is not UTF-8, so the run uses no unit cache', (t) => {
    const { dir } = repo(t, FILES);
    for (const byte of [0xfe, 0xff]) {
      writeFileSync(Buffer.concat([Buffer.from(join(dir, 'app/data-')), Buffer.from([byte])]), 'data\n');
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'names');
    const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
    assert.throws(() => unitFiles(join(dir, 'app'), tree, UNITS, FIXED), /not UTF-8/);
  });

  test('throws when git cannot read the tree', (t) => {
    const { dir } = repo(t, FILES);
    assert.throws(() => unitFiles(join(dir, 'app'), 'f'.repeat(40), UNITS, FIXED), /git ls-tree/);
  });
});

describe('listUnits', () => {
  const units = { list: 'list', whole_tree: [] };
  const printing = (stdout) => async () => ({ code: 0, stdout, output: '' });

  test('takes each line that the list prints as bytes, and fails on a name that is not UTF-8', async () => {
    assert.deepEqual(await listUnits(units, printing(Buffer.from('a b\n\nc é\n'))), ['a b', 'c é']);
    await assert.rejects(listUnits(units, printing(Buffer.from([0x61, 0xfe, 0x0a]))), /not UTF-8/);
  });
});

describe('the inputs file', () => {
  test('the schema takes the example of the README, and refuses a file without files', async () => {
    assert.deepEqual(
      await validateInputs({
        schema: 'ci-cd-inputs/v1',
        files: ['lib/a.js', '/abs/path/to/repo/lib/b.js'],
      }),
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
    assert.deepEqual(await readInputsFile(join(dir, 'none.json')), {
      problem: 'it wrote no inputs file',
    });
    assert.match((await at('bad.json', 'not json')).problem, /^its inputs file is not JSON: /);
    assert.match((await at('invalid.json', '{"schema":"ci-cd-inputs/v1"}')).problem, /^its inputs file is not valid: /);
  });
});

describe('runUnit', () => {
  // Runs one unit with a `run` that gives the results `results` in turn, and
  // returns the unit's result and the scope of each call of `run`.
  const runWith = async (t, scope, results) => {
    const root = realpathSync(tempDir(t, 'ci-cd-run-unit-'));
    const scopes = [];
    const run = async (command, vars, options) => {
      scopes.push(options?.scope);
      writeFileSync(join(vars.CI_CD_UNIT_DIR, `run-${scopes.length}`), '');
      return results[scopes.length - 1];
    };
    const dir = join(root, 'unit');
    const result = await runUnit('tests/a.test.sh', dir, { command: 'true' }, run, root, scope);
    return { result, scopes, files: readdirSync(dir) };
  };

  test('a scoped run that gave no number and failed runs again with no scope, in a new directory, and that run decides', async (t) => {
    const { result, scopes, files } = await runWith(t, 'ci-cd-x-1', [
      { code: 1, output: 'Failed to start transient scope unit\n', scope: null },
      { code: 0, output: 'ok\n', scope: null },
    ]);
    assert.deepEqual(scopes, ['ci-cd-x-1', undefined]);
    assert.deepEqual(files, ['run-2']);
    assert.equal(result.code, 0);
    assert.equal(result.output, 'ok\n');
    assert.equal(result.scope, null);
  });

  test('runs the command once when the scoped run gave a number, or exited 0, or had no scope', async (t) => {
    for (const [scope, first] of [
      ['ci-cd-x-1', { code: 1, output: '', scope: '42' }],
      ['ci-cd-x-1', { code: 0, output: '', scope: null }],
      [undefined, { code: 1, output: '', scope: null }],
    ]) {
      const { result, scopes } = await runWith(t, scope, [first]);
      assert.deepEqual(scopes, [scope]);
      assert.equal(result.code, first.code);
      assert.equal(result.scope, first.scope);
    }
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
