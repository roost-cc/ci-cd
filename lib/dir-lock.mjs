// A lock that several processes on one machine share: a directory that one
// process makes with mkdir, which fails for every other process while it
// exists. The result cache and the run log are shared by every checkout and
// entry point on the machine, so their changes take this lock.
import { mkdir, rm, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

// A holder keeps the lock for one short file operation. A lock older than this
// was left by a process that ended while it held it.
const STALE_MS = 60_000;
const WAIT_MS = 10_000;
const POLL_MS = 20;

/**
 * Runs `action` while this process holds the lock `path`, and returns its
 * result. Throws when another process holds the lock for longer than the wait.
 * @template T
 * @param {string} path the lock directory; its parent must exist
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function withDirLock(path, action) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await mkdir(path);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const held = await stat(path).then(
      (found) => Date.now() - found.mtimeMs,
      () => 0,
    );
    if (held > STALE_MS) await rm(path, { recursive: true, force: true });
    else if (Date.now() > deadline) throw new Error(`the lock ${path} is held by another process`);
    else await sleep(POLL_MS);
  }
  try {
    return await action();
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}
