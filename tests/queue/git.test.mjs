import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { createGit } from '../../lib/queue/git.mjs';

// A fake git on PATH: it writes each argument it gets on a line of ARGS_FILE,
// prints `out` and exits 0, or sleeps when its last argument is `sleep`.
const FAKE_GIT = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg"; done >"$ARGS_FILE"
for last in "$@"; do :; done
if [ "$last" = sleep ]; then exec sleep 30; fi
if [ "$last" = fail ]; then echo failed >&2; exit 3; fi
echo out
`;

let dir;
let argsFile;
let savedPath;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ci-cd-queue-git-'));
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin', 'git'), FAKE_GIT);
  await chmod(join(dir, 'bin', 'git'), 0o755);
  argsFile = join(dir, 'args');
  savedPath = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}${delimiter}${savedPath}`;
  process.env.ARGS_FILE = argsFile;
});
after(async () => {
  process.env.PATH = savedPath;
  delete process.env.ARGS_FILE;
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await rm(argsFile, { force: true });
});

async function receivedArgs() {
  return (await readFile(argsFile, 'utf8')).split('\n').slice(0, -1);
}

const git = createGit({ credentialHelper: '/opt/queue/credential helper', timeoutMs: 5000 });

test('a remote command gets the credential helper, after clearing any other', async () => {
  const result = await git(['ls-remote', 'https://git.example.invalid/r.git', 'refs/queue/*'], { remote: true });
  assert.deepEqual(result, { ok: true, code: 0, timedOut: false, stdout: 'out', stderr: '(no output)' });
  assert.deepEqual(await receivedArgs(), [
    '-c',
    'credential.helper=',
    '-c',
    'credential.helper=/opt/queue/credential helper',
    'ls-remote',
    'https://git.example.invalid/r.git',
    'refs/queue/*',
  ]);
});

test('a local command gets no credential helper', async () => {
  await git(['rev-parse', 'HEAD'], { cwd: dir });
  assert.deepEqual(await receivedArgs(), ['rev-parse', 'HEAD']);
});

test('a failing command resolves with its exit code and stderr', async () => {
  const result = await git(['fail']);
  assert.equal(result.ok, false);
  assert.equal(result.code, 3);
  assert.equal(result.stderr, 'failed');
});

test('a command that runs past the time limit is killed', async () => {
  const slow = createGit({ credentialHelper: 'x', timeoutMs: 200 });
  const started = Date.now();
  const result = await slow(['fetch', 'sleep'], { remote: true });
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  assert.match(result.stderr, /ran past 200 ms/);
});
