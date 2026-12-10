// Runs the shell suite tests/run.sh as one node:test test, so the coverage run
// counts every bin/ci child process and the JUnit report names the suite
// (F-218 Design §2).
//
// tests/run.sh does not inherit NODE_TEST_CONTEXT, so a `node --test` inside it
// runs its files and fails when they fail. It runs in a process group of its
// own. `node --test` sends SIGTERM to this file for SIGTERM and SIGINT, and a
// terminal sends this file SIGINT. On SIGTERM, SIGINT or SIGHUP, this file
// sends SIGTERM to the group, waits up to GRACE_MS for the group's last
// process, not only for run.sh, then sends SIGKILL to the group and ends by
// the signal. `node --test` dies on SIGHUP without passing it on: this file
// then has a new parent, and it stops as for SIGHUP. During a stop the test
// does not end, and if this file ends early (a report write to the dead parent
// fails), it sends SIGKILL to the group first.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('run.sh', import.meta.url));
const GRACE_MS = 3000;

test('tests/run.sh', async () => {
  // tests/run.sh unsets the pre-push hook's git variables itself.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn('sh', [script], { stdio: 'inherit', env, detached: true });
  const closed = new Promise((resolve) => {
    child.on('error', (error) => resolve({ error }));
    child.on('close', (status, signal) => resolve({ status, signal }));
  });

  // Signal 0 only checks the group. Returns false when the group has no process.
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    signalGroup('SIGTERM');
    for (let waited = 0; signalGroup(0) && waited < GRACE_MS; waited += 100) await delay(100);
    signalGroup('SIGKILL');
    process.exit(128 + constants.signals[signal]);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(signal));
  process.on('exit', () => stopping && signalGroup('SIGKILL'));
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && stop('SIGHUP'), 200).unref();

  const result = await closed;
  // stop() ends this file; a test that ended now would report to a parent that may be gone.
  if (stopping) await new Promise(() => {});
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `tests/run.sh exited ${result.status ?? result.signal}`);
});
