// A lock that several processes on one machine share: a flock(2) lock on an
// open file. The kernel frees it when the holder closes the file or ends, also
// when the holder is killed, so no code decides from a file's age or content
// whether the lock is held, and no code deletes a lock file. The result cache
// and the run log are shared by every checkout and entry point on the machine,
// so their changes take this lock.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { importDependency } from './schemas.mjs';

// A holder keeps the lock for a few short file operations. A wait longer than
// this fails the operation, which the cache and the run log report as a
// failure; it never takes the lock from a live holder.
const WAIT_MS = 10_000;
const POLL_MS = 20;

const busy = (error) => error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK';

/**
 * Runs `action` while this process holds the lock on the file `path`, and
 * returns its result. The file is made when it is missing, and stays. Throws
 * when another holder keeps the lock for longer than the wait. One process
 * takes the lock once at a time: a second take in the same process waits for
 * the first, as a take in another process does.
 * @template T
 * @param {string} path the lock file; its directory must exist
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function withFileLock(path, action) {
  const { default: fsExt } = await importDependency('fs-ext');
  // O_NOFOLLOW: a symbolic link at the path is an error, so the lock never
  // makes or reaches another file.
  const handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  try {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      try {
        fsExt.flockSync(handle.fd, 'exnb');
        break;
      } catch (error) {
        if (!busy(error)) throw error;
      }
      if (Date.now() > deadline) throw new Error(`the lock ${path} is held by another run`);
      await sleep(POLL_MS);
    }
    return await action();
  } finally {
    // Closing the file frees the lock.
    await handle.close();
  }
}
