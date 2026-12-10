// The test runners of package.json (F-218 review round 1). Both tiers run
// without git's repository variables, so a caller's GIT_DIR never reaches a
// test. A stub `node` on PATH records the environment that tests/node-test.sh
// gives it; no git variable points at a real repo. tests/run.test.mjs stops
// tests/run.sh on a signal, and a nested `node --test` in it runs its files.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPTS = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
const LOCAL_VARS = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  .stdout.split('\n')
  .filter(Boolean);
const CALLER_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'];

/** A temp dir removed after the test. */
function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const tier of ['test:unit', 'test:e2e']) {
  test(`tier scripts ignore the caller's git dir: ${tier}`, (t) => {
    const dir = tempDir(t, 'ci-cd-runners-');
    writeFileSync(join(dir, 'node'), '#!/bin/sh\nenv > "$STUB_ENV"\n');
    chmodSync(join(dir, 'node'), 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, STUB_ENV: join(dir, 'env') };
    for (const name of CALLER_VARS) env[name] = join(dir, 'decoy', name);
    const result = spawnSync('sh', ['-c', SCRIPTS[tier]], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const seen = readFileSync(join(dir, 'env'), 'utf8')
      .split('\n')
      .map((line) => line.split('=')[0])
      .filter((name) => LOCAL_VARS.includes(name));
    assert.deepEqual(seen, []);
  });
}

// Review round 2: tests/node-test.sh puts the checkout path into its coverage
// globs, so each glob character in it must match itself. Each row is a small
// checkout in a directory of that name. Its test imports one file of each
// kind, and the report must name the product file only. "../other" is outside
// the checkout.
const CHECKOUT_NAMES = [
  'plain',
  'with space',
  '[copy]',
  'star*',
  'question?',
  'brace{copy}',
  '{a,b}',
  'paren(x)',
  '+(x)',
  'a,b',
];
const MINI_FILES = {
  'src/math.js': 'export const one = 1;\n',
  'tests/helper.mjs': 'export const two = 2;\n',
  'node_modules/m/index.js': 'export const three = 3;\n',
  '../other/x.js': 'export const four = 4;\n',
  'tests/math.test.mjs': [
    "import { test } from 'node:test';",
    "import { one } from '../src/math.js';",
    "import { two } from './helper.mjs';",
    "import { three } from '../node_modules/m/index.js';",
    "import { four } from '../../other/x.js';",
    "test('sum', () => { if (one + two + three + four !== 10) throw new Error('sum'); });",
    '',
  ].join('\n'),
};

describe('coverage handles glob characters in the checkout path', { concurrency: true }, () => {
  for (const name of CHECKOUT_NAMES) {
    test(name, (t) => {
      const root = join(tempDir(t, 'ci-cd-checkout-glob-'), `ci-cd ${name}`);
      for (const [file, text] of Object.entries(MINI_FILES)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
      writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
      symlinkSync(join(ROOT, 'tests', 'node-test.sh'), join(root, 'tests', 'node-test.sh'));
      const result = spawnSync('sh', [join(root, 'tests', 'node-test.sh'), 'probe', 'tests/math.test.mjs'], {
        cwd: root,
        env: ENV,
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /ℹ pass 1/);
      const files = readFileSync(join(root, 'reports', 'probe.lcov'), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('SF:'));
      assert.deepEqual(files, ['SF:src/math.js']);
    });
  }
});

// tests/run.test.mjs behaves as it did when a shell ran tests/run.sh. Each case
// copies it beside a stub run.sh in a temp dir. The test's own
// NODE_TEST_CONTEXT would make the outer `node --test` a child runner.
const RUN_TEST = readFileSync(join(ROOT, 'tests', 'run.test.mjs'), 'utf8');
const ENV = { ...process.env };
delete ENV.NODE_TEST_CONTEXT;

/** A temp dir with run.test.mjs and the given run.sh. */
function runSuite(t, runSh) {
  const dir = tempDir(t, 'ci-cd-run-test-');
  writeFileSync(join(dir, 'run.test.mjs'), RUN_TEST);
  writeFileSync(join(dir, 'run.sh'), runSh);
  return dir;
}

/** @param {number} pid */
function alive(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(' ')[0] !== 'Z';
  } catch {
    return false;
  }
}

// run.sh writes the pids to stop in "$0.pids". The second row's child ignores
// SIGTERM and outlives run.sh, so only the SIGKILL pass stops it (review
// round 2).
const STOP_CASES = {
  'run.sh': 'echo $$ > "$0.pids"\nsleep 30\n',
  'a descendant that ignores SIGTERM': 'sh -c \'trap "" TERM; exec sleep 30\' &\necho "$$ $!" > "$0.pids"\nwait\n',
};

describe('signal to the runner stops every process of run.sh', { concurrency: true }, () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    for (const [what, body] of Object.entries(STOP_CASES)) {
      test(`${signal}: ${what}`, async (t) => {
        const dir = runSuite(t, body);
        const pidFile = join(dir, 'run.sh.pids');
        const runner = spawn('node', ['--test', join(dir, 'run.test.mjs')], {
          env: ENV,
          stdio: 'ignore',
          detached: true,
        });
        const closed = new Promise((resolve) => runner.on('close', resolve));
        while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8').endsWith('\n')) await delay(50);
        const pids = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
        await delay(300);
        process.kill(runner.pid, signal);
        await closed;
        for (let waited = 0; pids.some(alive) && waited < 6000; waited += 100) await delay(100);
        const survivors = pids.filter(alive);
        for (const pid of survivors) process.kill(pid, 'SIGKILL');
        assert.deepEqual(survivors, [], `still running after ${signal} to the runner`);
      });
    }
  }
});

test('nested node --test failure fails the script', (t) => {
  const dir = runSuite(t, 'node --test "$(dirname "$0")/inner.mjs"\n');
  writeFileSync(
    join(dir, 'inner.mjs'),
    "import { test } from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n",
  );
  const result = spawnSync('node', ['--test', join(dir, 'run.test.mjs')], { env: ENV, encoding: 'utf8' });
  assert.notEqual(result.status, 0, `the outer run passed:\n${result.stdout}`);
});
