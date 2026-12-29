import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Makes a new directory under `os.tmpdir()` whose name starts with `prefix`,
 * and returns its real path: the path with every link resolved, as the kernel
 * and git give it back. The caller removes the directory.
 * @param {string} prefix
 * @returns {string}
 */
export function realTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}
