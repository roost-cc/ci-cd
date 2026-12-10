// Runs the shell suite tests/run.sh as one node:test test, so the coverage run
// counts every bin/ci child process and the JUnit report names the suite
// (F-218 Design §2).
//
// tests/run.sh does not inherit NODE_TEST_CONTEXT, so a `node --test` inside it
// runs its files and fails when they fail. It runs in a process group of its
// own. `node --test` sends SIGTERM to this file for SIGTERM and SIGINT, and a
// terminal sends this file SIGINT. On SIGTERM, SIGINT or SIGHUP, this file
// sends SIGTERM to the group, SIGKILL after GRACE_MS, and ends by the signal.
// `node --test` dies on SIGHUP without passing it on: this file then has a new
// parent, and it stops as for SIGHUP.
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
  let running = true;
  const closed = new Promise((resolve) => {
    child.on('error', (error) => resolve({ error }));
    child.on('close', (status, signal) => resolve({ status, signal }));
  }).finally(() => (running = false));

  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group has ended.
    }
  };
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    signalGroup('SIGTERM');
    for (let waited = 0; running && waited < GRACE_MS; waited += 100) await delay(100);
    signalGroup('SIGKILL');
    process.exit(128 + constants.signals[signal]);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(signal));
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && stop('SIGHUP'), 200).unref();

  const result = await closed;
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `tests/run.sh exited ${result.status ?? result.signal}`);
});
