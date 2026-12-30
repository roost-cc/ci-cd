import { spawn } from 'node:child_process';

/**
 * Starts `command` with `args` and `options` through `start` (spawn's
 * signature), or calls `failed(error)` and returns null. spawn reports some
 * failures to start as an `error` event (ENOENT, EACCES) and throws others at
 * once (ELOOP, ENOTDIR, a word with a NUL character). A caller gives its
 * handler of the `error` event as `failed` too, so both take one path.
 * @param {(error: Error) => void} failed
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} options
 * @param {typeof spawn} [start]
 * @returns {import('node:child_process').ChildProcess | null}
 */
export function spawnOr(failed, command, args, options, start = spawn) {
  try {
    return start(command, args, options);
  } catch (error) {
    failed(error);
    return null;
  }
}
