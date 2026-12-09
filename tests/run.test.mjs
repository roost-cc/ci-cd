// Runs the shell suite tests/run.sh as one node:test test, so the coverage run
// counts every bin/ci child process and the JUnit report names the suite
// (F-218 Design §2).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('run.sh', import.meta.url));

test('tests/run.sh', () => {
  // A pre-push hook sets these; the suite's own git repos must not find this clone through them.
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('sh', [script], { env, stdio: 'inherit' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `tests/run.sh exited ${result.status ?? result.signal}`);
});
