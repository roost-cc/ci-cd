// Helpers of the node:test suites: git, and a git repo with files committed.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { tempDir } from './temp-dir.mjs';

/**
 * The output of git `args` in `cwd`, trimmed, with a test author.
 * @param {string} cwd
 * @param {...string} args
 */
export function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * A git repo in a new temp dir whose name starts with `prefix`, removed after
 * the test `t`, with `files` (path to text) committed on main.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} files
 * @param {string} prefix
 */
export function repo(t, files, prefix) {
  const dir = tempDir(t, prefix);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'files');
  return dir;
}
