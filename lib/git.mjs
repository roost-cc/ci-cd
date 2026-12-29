// Git as ci-cd runs it: without a hook's git variables, and the base of a
// change, which `vulns`, the fast check and the coverage stage share.
import { spawnSync } from 'node:child_process';

import { fail } from './runner-error.mjs';

// A hook's GIT_DIR and friends point at the pushing repo from its root. Git run
// anywhere else (our own calls, a step's tests in a temp dir) would act on it.
export const HOOK_GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];

export function withoutHookGitVars() {
  const env = { ...process.env };
  for (const name of HOOK_GIT_VARS) delete env[name];
  return env;
}

/**
 * Git run from `cwd`, without the hook's git variables (HOOK_GIT_VARS). A
 * `timeout` (ms) that runs out kills git and is not `ok`. Output over
 * `maxBuffer` bytes (by default Node's limit of about 1 MiB) kills git too.
 * `stdout` has no white space at its ends, unless `raw` is set: a list that
 * `-z` ends with NUL starts with a path, which may start with a space. With
 * `raw`, output that is not UTF-8 is not `ok`: a path can hold any byte, and
 * a decoder that put U+FFFD in place of each bad byte could make two paths
 * one.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ timeout?: number, maxBuffer?: number, raw?: boolean }} [options]
 */
export function git(cwd, args, { timeout, maxBuffer, raw = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env: withoutHookGitVars(),
    encoding: raw ? 'buffer' : 'utf8',
    timeout,
    ...(maxBuffer ? { maxBuffer } : {}),
  });
  const stderr = String(result.stderr || '').trim() || result.error?.message || '(no output)';
  if (!raw) {
    return {
      ok: result.status === 0,
      status: result.status,
      stdout: (result.stdout || '').trim(),
      stderr,
    };
  }
  const stdout = strictUtf8(result.stdout || Buffer.alloc(0));
  if (stdout === null)
    return {
      ok: false,
      status: result.status,
      stdout: '',
      stderr: 'git printed a path that is not UTF-8',
    };
  return { ok: result.status === 0, status: result.status, stdout, stderr };
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The text of the UTF-8 bytes `bytes`, or null when they are not UTF-8.
 * @param {Uint8Array} bytes
 */
export function strictUtf8(bytes) {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return null;
  }
}

// Where the base is taken from without `ref`, first that resolves. A
// `--single-branch` clone may have no origin/HEAD.
const BASE_REFS = ['origin/HEAD', 'origin/main'];

/**
 * The base of a change to `commit` in the checkout at `dir`. It is `fromRef`
 * when that names a commit (the remote's old tip on a push). Otherwise it is
 * the merge base of `commit` and `ref`, or of the first of origin/HEAD,
 * origin/main that exists. Returns `{ ref, commit }`: the ref the merge base was
 * taken with (null for `fromRef`) and the base's commit ID. Throws when there is
 * no base.
 * @param {string} dir
 * @param {{ ref?: string, fromRef?: string, commit?: string }} [from]
 */
export function baseCommit(dir, { ref, fromRef, commit = 'HEAD' } = {}) {
  if (!git(dir, ['rev-parse', '--is-inside-work-tree']).ok) fail('not a git checkout');
  if (fromRef) {
    const from = git(dir, ['rev-parse', '--verify', '--quiet', `${fromRef}^{commit}`]);
    if (from.ok) return { ref: null, commit: from.stdout };
  }
  const candidates = ref ? [ref] : BASE_REFS;
  const found = candidates.find((name) => git(dir, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).ok);
  if (found === undefined) fail(`no base ref: ${candidates.join(', ')} not found`);
  const mergeBase = git(dir, ['merge-base', commit, found]);
  if (!mergeBase.ok) fail(`no merge base between ${commit} and ${found}`);
  return { ref: found, commit: mergeBase.stdout };
}
