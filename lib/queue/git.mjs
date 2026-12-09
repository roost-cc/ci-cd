// The one place the queue starts git. It runs git without blocking, kills it
// when it runs past its time limit, and gives every command that reaches a
// remote the config's credential helper. The queue holds no credential itself.
import { spawn } from 'node:child_process';

/**
 * @typedef {object} GitResult
 * @property {boolean} ok        git exited 0.
 * @property {number | null} code git's exit code; null when git was killed.
 * @property {boolean} timedOut  git ran past its time limit and was killed.
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {((args: string[], options?: { cwd?: string, remote?: boolean }) => Promise<GitResult>) & {
 *   stream: (args: string[], options?: { cwd?: string }) => { stdout: import('node:stream').Readable, result: Promise<GitResult> },
 * }} QueueGit
 * Runs `git <args>` from `cwd`. With `remote`, the command reaches a remote,
 * and git gets the credential helper. `stream` runs a local command whose
 * output is a stream, for example `git bundle create -`: its `result` has an
 * empty `stdout`.
 */

/**
 * The queue's git.
 * @param {{ credentialHelper: string, timeoutMs: number }} settings
 * @returns {QueueGit}
 */
export function createGit({ credentialHelper, timeoutMs }) {
  // The empty value clears any helper that git's own config sets.
  const credentialArgs = ['-c', 'credential.helper=', '-c', `credential.helper=${credentialHelper}`];
  const git = (args, { cwd, remote = false } = {}) =>
    runGit(remote ? [...credentialArgs, ...args] : args, { cwd, timeoutMs }).result;
  git.stream = (args, { cwd } = {}) => runGit(args, { cwd, timeoutMs, stream: true });
  return git;
}

function runGit(args, { cwd, timeoutMs, stream = false }) {
  // A service has no terminal: git fails instead of asking for a password.
  const child = spawn('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    if (!stream) child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    let settled = false;
    const settle = (code, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        timedOut,
        stdout: Buffer.concat(stdout).toString('utf8').trim(),
        stderr: Buffer.concat(stderr).toString('utf8').trim() || message,
      });
    };
    // git could not start, for example when it is not on PATH.
    child.on('error', (error) => settle(null, error.message));
    child.on('close', (code) => settle(code, timedOut ? `git ran past ${timeoutMs} ms and was killed` : '(no output)'));
  });
  return { stdout: child.stdout, result };
}
