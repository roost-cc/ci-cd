// The test runners of package.json (F-218 review round 1). Both tiers run
// without git's repository variables, so a caller's GIT_DIR never reaches a
// test. A stub `node` on PATH records the environment that tests/node-test.sh
// gives it; no git variable points at a real repo.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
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
