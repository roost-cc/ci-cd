// The one place the queue starts a process: git (git.mjs), the publish
// command (records.mjs) and the repro's gates (repro.mjs). It runs the process
// without blocking, collects its output, and kills it when it runs past its
// time limit.
import { spawn } from 'node:child_process';

/**
 * How a process ended.
 * @typedef {object} ProcessResult
 * @property {boolean} ok        The process exited 0.
 * @property {number | null} code Its exit code; null when it could not start or was killed.
 * @property {boolean} timedOut  It ran past its time limit and was killed.
 * @property {string} stdout     Its output, trimmed; empty when the caller reads it as a stream.
 * @property {string} stderr     Its error output, trimmed; when it wrote none, why it ended.
 */

/**
 * Runs `command` with `args`. With `stream`, the caller reads the process's
 * output from `stdout`, and the result's `stdout` is empty. The caller may
 * also read `stderr`; the result still holds it.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, stream?: boolean }} [options]
 *   `timeoutMs`: the time limit; none when it is not set.
 * @returns {{ stdout: import('node:stream').Readable, stderr: import('node:stream').Readable, result: Promise<ProcessResult> }}
 */
export function runProcess(command, args, { cwd, env, timeoutMs, stream = false } = {}) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    if (!stream) child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, timeoutMs);
    let settled = false;
    const settle = (code, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        timedOut,
        stdout: Buffer.concat(stdout).toString('utf8').trim(),
        stderr: Buffer.concat(stderr).toString('utf8').trim() || why,
      });
    };
    // The command could not start, for example when it does not exist.
    child.on('error', (error) => settle(null, `${command} could not start: ${error.message}`));
    child.on('close', (code, signal) => {
      if (timedOut) settle(code, `${command} ran past ${timeoutMs} ms and was killed`);
      else if (code === null) settle(code, `${command} was killed by ${signal}`);
      else settle(code, '(no output)');
    });
  });
  return { stdout: child.stdout, stderr: child.stderr, result };
}
