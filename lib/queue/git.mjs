// The one place the queue starts git. It runs git without blocking, kills it
// when it runs past its time limit, and gives every command that reaches a
// remote the config's credential helper. The queue holds no credential itself.
import { runProcess } from './process.mjs';

/** @typedef {import('./process.mjs').ProcessResult} GitResult */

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

/**
 * Runs git in the bare clone `clone` of the repo `name`, and resolves to its
 * stdout.
 * @param {QueueGit} git
 * @param {string} clone
 * @param {string} name
 * @returns {(args: string[], options?: { remote?: boolean }) => Promise<string>}
 * @throws when git fails, with the repo's name and the command.
 */
export function inClone(git, clone, name) {
  return async (args, options = {}) => {
    const result = await git(args, { cwd: clone, ...options });
    if (!result.ok) throw new Error(`${name}: git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  };
}

function runGit(args, { cwd, timeoutMs, stream = false }) {
  // A service has no terminal: git fails instead of asking for a password.
  return runProcess('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs, stream });
}
