// lib/lang/v8-inputs.mjs and lib/units.mjs: a unit's inputs from the V8
// coverage files that a real node run wrote, and the cases that give no valid
// inputs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { readV8Inputs } from '../lib/lang/v8-inputs.mjs';
import { readUnitInputs, unitReportFiles } from '../lib/units.mjs';
import { tempDir } from './temp-dir.mjs';

// Runs main.mjs in a new project, with NODE_V8_COVERAGE set to <unit>/v8:
// main.mjs imports lib/a.js and a package under node_modules, and starts a
// child node process that loads lib/b.cjs. Returns the project and the unit
// directory.
function coveredRun(t) {
  // Node names a module by its real path.
  const project = realpathSync(tempDir(t, 'ci-cd-v8-'));
  const files = {
    'package.json': '{ "type": "module" }\n',
    'lib/a.js': 'export const a = 1;\n',
    'lib/b.cjs': 'module.exports = 2;\n',
    'lib/unused.js': 'export const unused = 3;\n',
    'node_modules/dep/index.js': 'module.exports = 4;\n',
    'main.mjs': [
      "import { execFileSync } from 'node:child_process';",
      "import { a } from './lib/a.js';",
      "import dep from 'dep';",
      "execFileSync(process.execPath, ['-e', 'require(\"./lib/b.cjs\")'], { cwd: import.meta.dirname });",
      'console.log(a + dep);',
      '',
    ].join('\n'),
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(project, name, '..'), { recursive: true });
    writeFileSync(join(project, name), text);
  }
  const unit = join(project, 'unit');
  execFileSync(process.execPath, ['main.mjs'], {
    cwd: project,
    env: { ...process.env, NODE_V8_COVERAGE: join(unit, 'v8') },
  });
  return { project, unit };
}

describe('the inputs from V8 coverage', () => {
  test('are the file: scripts that the process and its child loaded', async (t) => {
    const { project, unit } = coveredRun(t);
    assert.equal(readdirSync(join(unit, 'v8')).length, 2, 'one coverage file for each process');
    const { files } = await readV8Inputs(join(unit, 'v8'));
    const inProject = files.filter((file) => file.startsWith(`${project}/`)).sort();
    const loaded = ['lib/a.js', 'lib/b.cjs', 'main.mjs', 'node_modules/dep/index.js'];
    assert.deepEqual(
      inProject,
      loaded.map((file) => join(project, file)),
    );
    assert.ok(
      files.every((file) => file.startsWith('/')),
      'a URL that is not a file: URL, such as node:fs, is no input',
    );
  });

  test('readUnitInputs reads the directory and then removes it', async (t) => {
    const { project, unit } = coveredRun(t);
    const { files } = await readUnitInputs(unit, { v8_coverage: 'v8' }, assert.fail);
    assert.ok(files.includes(join(project, 'lib/b.cjs')));
    assert.equal(existsSync(join(unit, 'v8')), false);
  });

  test('a removal that fails goes to the failure handler, and the inputs stay', async (t) => {
    if (process.getuid?.() === 0) return t.skip('root can remove a directory that is not writable');
    const { project, unit } = coveredRun(t);
    const sub = join(unit, 'v8', 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'f'), '');
    chmodSync(sub, 0o555);
    const failures = [];
    const { files } = await readUnitInputs(unit, { v8_coverage: 'v8' }, (path, error) =>
      failures.push([path, error.code]),
    );
    // So that the temp dir can be removed.
    chmodSync(sub, 0o755);
    assert.ok(files.includes(join(project, 'lib/b.cjs')));
    assert.deepEqual(failures, [[join(unit, 'v8'), 'EACCES']]);
  });

  test('a missing or empty directory, or a file that is not V8 coverage, gives the problem', async (t) => {
    const unit = tempDir(t, 'ci-cd-v8-unit-');
    const at = async (files) => {
      mkdirSync(join(unit, 'v8'), { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(unit, 'v8', name), text);
      const inputs = await readUnitInputs(unit, { v8_coverage: 'v8' }, assert.fail);
      assert.equal(existsSync(join(unit, 'v8')), false, 'the directory is removed');
      return inputs;
    };
    assert.deepEqual(await readUnitInputs(unit, { v8_coverage: 'v8' }, assert.fail), {
      problem: 'it wrote no V8 coverage',
    });
    assert.deepEqual(await at({}), { problem: 'it wrote no V8 coverage' });
    assert.match(
      (await at({ 'a.json': '{"result":[]}', 'b.json': 'not json' })).problem,
      /^its V8 coverage file b\.json is not valid: /,
    );
    assert.match((await at({ 'a.json': '{}' })).problem, /^its V8 coverage file a\.json is not valid: /);
  });

  test('a result that is not a list gives the problem; an empty list gives no file', async (t) => {
    const at = async (text) => {
      const dir = tempDir(t, 'ci-cd-v8-result-');
      writeFileSync(join(dir, 'coverage.json'), text);
      return readV8Inputs(dir);
    };
    for (const text of ['{"result":""}', '{"result":"file:///a.js"}', '{"result":{}}', '{"result":null}', '{}']) {
      assert.match((await at(text)).problem, /^its V8 coverage file coverage\.json is not valid: /, text);
    }
    assert.deepEqual(await at('{"result":""}'), {
      problem: 'its V8 coverage file coverage.json is not valid: its result is not a list',
    });
    assert.deepEqual(await at('{"result":[]}'), { files: [] });
    assert.deepEqual(await at('{"result":[{"url":"file:///a.js"},{"url":"node:fs"}]}'), { files: ['/a.js'] });
  });
});

describe("a unit's paths", () => {
  // A unit directory beside a sibling directory, other/, each in a new temp dir;
  // `files` (path to text) are written from their common parent.
  function unitBeside(t, files) {
    const top = realpathSync(tempDir(t, 'ci-cd-unit-paths-'));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(top, name, '..'), { recursive: true });
      writeFileSync(join(top, name), text);
    }
    mkdirSync(join(top, 'unit'), { recursive: true });
    return { top, unit: join(top, 'unit') };
  }
  const V8 = JSON.stringify({ result: [{ url: 'file:///a.js' }] });

  test('V8 coverage through a link outside the unit is neither read nor removed', async (t) => {
    const { top, unit } = unitBeside(t, { 'other/v8/coverage.json': V8, 'other/v8/junit.xml': '<testsuites/>' });
    symlinkSync('../other', join(unit, 'alias'));
    assert.deepEqual(await readUnitInputs(unit, { v8_coverage: 'alias/v8' }, assert.fail), {
      problem: 'its V8 coverage alias/v8 is not a directory inside its directory',
    });
    assert.deepEqual(readdirSync(join(top, 'other', 'v8')).sort(), ['coverage.json', 'junit.xml']);
  });

  test('V8 coverage that holds a report through a link is neither read nor removed', async (t) => {
    const { unit } = unitBeside(t, { 'unit/out/coverage.json': V8, 'unit/out/junit.xml': '<testsuites/>' });
    symlinkSync('.', join(unit, 'alias'));
    const { files } = await unitReportFiles(unit, ['out/junit.xml']);
    assert.deepEqual(await readUnitInputs(unit, { v8_coverage: 'alias/out' }, assert.fail, [...files.values()]), {
      problem: 'its V8 coverage alias/out holds one of its reports',
    });
    assert.equal(existsSync(join(unit, 'out', 'junit.xml')), true);
    // Without that report, the same directory is read, report and all, and removed.
    assert.match(
      (await readUnitInputs(unit, { v8_coverage: 'alias/out' }, assert.fail)).problem,
      /^its V8 coverage file junit\.xml is not valid: /,
    );
    assert.equal(existsSync(join(unit, 'out')), false);
  });

  test('an inputs file through a link outside the unit is not read', async (t) => {
    const inputs = JSON.stringify({ schema: 'ci-cd-inputs/v1', files: ['a.js'] });
    const { unit } = unitBeside(t, { 'other/inputs.json': inputs, 'unit/own.json': inputs });
    symlinkSync('../other/inputs.json', join(unit, 'inputs.json'));
    assert.deepEqual(await readUnitInputs(unit, { file: 'inputs.json' }, assert.fail), {
      problem: 'its inputs file inputs.json is not a file inside its directory',
    });
    assert.deepEqual(await readUnitInputs(unit, { file: 'missing.json' }, assert.fail), {
      problem: 'it wrote no inputs file',
    });
    assert.deepEqual(await readUnitInputs(unit, { file: 'own.json' }, assert.fail), { files: ['a.js'] });
  });

  test('a report is a file of its own inside the unit', async (t) => {
    const { unit } = unitBeside(t, { 'other/junit.xml': 'x', 'unit/junit.xml': 'x', 'unit/real.lcov': 'x' });
    mkdirSync(join(unit, 'dir.lcov'));
    symlinkSync('../other/junit.xml', join(unit, 'outside.xml'));
    symlinkSync('junit.xml', join(unit, 'same.lcov'));
    symlinkSync('real.lcov', join(unit, 'linked.lcov'));
    const found = async (paths) => {
      const { files, missing } = await unitReportFiles(unit, paths);
      return { files: Object.fromEntries(files), missing };
    };
    assert.deepEqual(await found(['junit.xml', 'linked.lcov']), {
      files: { 'junit.xml': join(unit, 'junit.xml'), 'linked.lcov': join(unit, 'real.lcov') },
      missing: [],
    });
    assert.deepEqual(await found(['junit.xml', 'dir.lcov']), {
      files: { 'junit.xml': join(unit, 'junit.xml') },
      missing: ['dir.lcov'],
    });
    assert.deepEqual(await found(['outside.xml', 'same.lcov']), {
      files: { 'same.lcov': join(unit, 'junit.xml') },
      missing: ['outside.xml'],
    });
    assert.deepEqual(await found(['junit.xml', 'same.lcov']), {
      files: { 'junit.xml': join(unit, 'junit.xml') },
      missing: ['same.lcov'],
    });
    assert.deepEqual(await found(['.', 'missing.xml']), { files: {}, missing: ['.', 'missing.xml'] });
  });
});
