// lib/lang/v8-inputs.mjs and lib/units.mjs: a unit's inputs from the V8
// coverage files that a real node run wrote, and the cases that give no valid
// inputs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { readV8Inputs } from '../lib/lang/v8-inputs.mjs';
import { readUnitInputs } from '../lib/units.mjs';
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
    assert.deepEqual(inProject, loaded.map((file) => join(project, file)));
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
