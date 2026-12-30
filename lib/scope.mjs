// A shell command in a systemd user scope of its own. Every process below
// the command stays in the scope, so the scope's number (the inode of its
// cgroup directory) ties what those processes do to the command, and one
// `systemctl --user stop` ends what the command left running.
import { randomBytes } from 'node:crypto';

import { spawnOr } from './spawn.mjs';

// The flags of `systemd-run` for a scope. `--user` asks the user's service
// manager, so no root is needed. `--scope` runs the command in this process
// tree, in a new scope: `systemd-run` execs it, so the caller's child is the
// command's shell and its pipes are the command's. `--quiet` keeps
// `systemd-run`'s own lines out of the command's output. `--collect` lets
// systemd forget a scope whose command failed, so its name can come again.
// `--expand-environment=no` passes `$NAME` in the command to the shell as text.
export const SCOPE_FLAGS = ['--user', '--scope', '--quiet', '--collect', '--expand-environment=no'];

// The shell that `systemd-run` starts inside the scope runs this first. It
// reads its cgroup path from the one line of /proc/self/cgroup (cgroup v2:
// `0::<path>`), writes the inode of that directory under /sys/fs/cgroup to
// file descriptor 3, and closes descriptor 3, so the caller's pipe ends and
// the command cannot hold it. Then it execs the command, its first argument.
const SCOPE_PRELUDE =
  'IFS=: read -r _ _ scope </proc/self/cgroup && stat -c %i "/sys/fs/cgroup$scope" >&3; exec 3>&-; exec sh -c "$1"';

/**
 * A new id of a run: 12 random hex digits, the `<run>` of scopeName.
 * @returns {string}
 */
export function runId() {
  return randomBytes(6).toString('hex');
}

/**
 * The name of the scope number `n` of the run `run`. The pattern of stopScopes
 * matches every name of the run.
 * @param {string} run
 * @param {number | string} n
 */
export function scopeName(run, n) {
  return `ci-cd-${run}-${n}`;
}

/**
 * Starts the shell command `command` in a new user scope named `name`, with
 * the environment `env` and the working directory `cwd`. The child leads a
 * process group of its own, with no standard input and its standard output and
 * error as pipes. `number` resolves to the scope's number as decimal text when
 * the pipe of descriptor 3 ends, or to null when the pipe gave no number: it
 * gave nothing, something that is not one decimal number on one line, or a
 * read error. When `systemd-run` cannot start at all, `child` is null and
 * `error` says why, whether spawn threw or reported it as an event.
 * @param {string} name
 * @param {string} command
 * @param {{ cwd: string, env: NodeJS.ProcessEnv }} options
 * @returns {{ child: import('node:child_process').ChildProcess | null, number: Promise<string | null>, error?: Error }}
 */
export function spawnInScope(name, command, { cwd, env }) {
  let error;
  const child = spawnOr(
    (thrown) => (error = thrown),
    'systemd-run',
    [...SCOPE_FLAGS, `--unit=${name}`, '--', 'sh', '-c', SCOPE_PRELUDE, 'sh', command],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], detached: true },
  );
  if (!child) return { child, number: Promise.resolve(null), error };
  const pipe = child.stdio[3];
  const number = new Promise((resolveNumber) => {
    const chunks = [];
    let broken = false;
    pipe.on('data', (chunk) => chunks.push(chunk));
    pipe.on('error', () => (broken = true));
    pipe.on('close', () => resolveNumber(broken ? null : scopeNumber(Buffer.concat(chunks).toString())));
  });
  return { child, number };
}

/**
 * The scope number of the text that the prelude wrote, or null: the prelude
 * writes one decimal number and a line break (stat -c %i).
 * @param {string} text
 * @returns {string | null}
 */
function scopeNumber(text) {
  return /^(0|[1-9][0-9]*)\n?$/.exec(text)?.[1] ?? null;
}

let scopeCheck;

/**
 * Whether this machine can start a user scope: one scope that runs `true`,
 * with SCOPE_FLAGS. The result is kept for the process. When the scope cannot
 * start, `why` is the first line of the error.
 * @returns {Promise<{ ok: true } | { ok: false, why: string }>}
 */
export function canScope() {
  scopeCheck ??= new Promise((resolveCheck) => {
    const failed = (error) => resolveCheck({ ok: false, why: firstLine(error.message) });
    const child = spawnOr(failed, 'systemd-run', [...SCOPE_FLAGS, '--', 'true'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (!child) return;
    const stderr = [];
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', failed);
    child.on('close', (code) => {
      if (code === 0) return resolveCheck({ ok: true });
      const why = firstLine(Buffer.concat(stderr).toString()) || `systemd-run exited with ${code}`;
      resolveCheck({ ok: false, why });
    });
  });
  return scopeCheck;
}

/**
 * Stops every scope of the run `run` (scopeName), and with them each process
 * that their commands left running. Resolves when `systemctl` has ended,
 * whatever its exit code: a pattern that matches no scope is no error. It
 * never rejects: when `systemctl` cannot start, it resolves at once.
 * @param {string} run
 * @returns {Promise<void>}
 */
export function stopScopes(run) {
  return new Promise((resolveStop) => {
    const stopped = () => resolveStop();
    const child = spawnOr(stopped, 'systemctl', ['--user', 'stop', `${scopeName(run, '*')}.scope`], {
      stdio: 'ignore',
    });
    if (!child) return;
    child.on('error', stopped);
    child.on('close', () => resolveStop());
  });
}

/** @param {string} text */
function firstLine(text) {
  return text.split('\n')[0];
}
