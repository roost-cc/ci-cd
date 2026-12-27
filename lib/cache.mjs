// The result cache: a stage's pass and its reports, stored under a key made
// from the checkout's tree and the options of the run. An entry is the
// directory <location>/results/<key>/, with entry.json and reports/. The cache
// is an aid, never a part of the verdict: an operation that fails on the file
// system reports the failure to `onFailure` and throws nothing, and a lookup
// that fails finds no entry.
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { git } from './git.mjs';
import { CACHE_SCHEMA, validateCacheEntry } from './schemas.mjs';

export { CACHE_SCHEMA };
const KEY_FORMAT = 1;
const KEY = /^[0-9a-f]{64}$/;
// A write in progress: a directory beside the entries, renamed into place when whole.
const UNFINISHED = '.tmp-';
const DAY_MS = 24 * 60 * 60 * 1000;

// An entry.json that the cache cannot use: it counts as no entry.
class UnusableEntry extends Error {}

/**
 * The key of a stage: the SHA-256, as hex, of the JSON text of its parts in a
 * fixed order. `target` and `platform` are null when the run has none.
 * @param {{ tree: string, stage: string, mode: string, target?: string | null, platform?: string | null }} parts
 */
export function cacheKey({ tree, stage, mode, target = null, platform = null }) {
  const text = JSON.stringify({ format: KEY_FORMAT, tree, stage, mode, target, platform });
  return createHash('sha256').update(text).digest('hex');
}

/**
 * The tree of HEAD in the checkout at `dir`, or null when it has none.
 * @param {string} dir
 */
export function checkoutTree(dir) {
  const result = git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
  return result.ok ? result.stdout : null;
}

/**
 * Whether the checkout at `dir` has no change to a tracked file and no
 * untracked file that git does not ignore. A checkout that git cannot read is
 * not clean. `--untracked-files=all` overrides a user's setting that hides
 * untracked files.
 * @param {string} dir
 */
export function isClean(dir) {
  const result = git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return result.ok && result.stdout === '';
}

/**
 * The cache at `location`. Each operation calls `onFailure(path, error)` when
 * the file system fails it, and then returns as if nothing were stored.
 * @param {{ location: string, keepDays: number }} config
 * @param {(path: string, error: Error) => void} onFailure
 */
export function openCache({ location, keepDays }, onFailure) {
  const results = join(location, 'results');
  const entryDir = (key) => join(results, key);

  // A name beside the entries for a write in progress or a removal in progress.
  const unfinished = (name) => join(results, `${UNFINISHED}${name}-${process.pid}-${randomBytes(4).toString('hex')}`);

  // Runs `action`; a failure goes to onFailure with `path`, and gives `fallback`.
  async function guarded(path, fallback, action) {
    try {
      return await action();
    } catch (error) {
      onFailure(path, error);
      return fallback;
    }
  }

  // Removes the entry directory of `key`. It is first renamed out of the key's
  // name, so a removal that stops part way leaves an unfinished directory, which
  // a later removal deletes, and never a partial entry under the key.
  async function discard(key) {
    const moved = await moveAway(key);
    if (moved) await rm(moved, { recursive: true, force: true });
  }

  // Renames the entry directory of `key` out of the key's name. Returns the new
  // name, or null when the key has no directory.
  async function moveAway(key) {
    const moved = unfinished(key);
    try {
      await rename(entryDir(key), moved);
    } catch (error) {
      // Another run removed it already.
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    return moved;
  }

  // The entry.json of `key`, or null when the key's directory has none: a
  // directory under the key's name without one was left by an earlier fault,
  // and is no entry. The directory is shared by every checkout on the machine,
  // so an entry.json that does not parse or that its schema refuses (another
  // version of ci-cd or a hand edit wrote it) throws an UnusableEntry.
  async function readEntry(key) {
    let text;
    try {
      text = await readFile(join(entryDir(key), 'entry.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let entry;
    try {
      entry = JSON.parse(text);
    } catch (error) {
      throw new UnusableEntry(error.message);
    }
    const errors = await validateCacheEntry(entry);
    if (errors.length > 0 || entry.key !== key) {
      throw new UnusableEntry(
        `not a ${CACHE_SCHEMA} entry of key ${key}${errors.length > 0 ? `: ${errors.join('; ')}` : ''}`,
      );
    }
    return entry;
  }

  // Whether the key's directory holds an entry that readEntry accepts.
  async function usable(key) {
    try {
      return (await readEntry(key)) !== null;
    } catch (error) {
      if (error instanceof UnusableEntry) return false;
      throw error;
    }
  }

  return {
    /**
     * The entry.json of `key`, or null when there is none or it cannot be read.
     * @param {string} key
     */
    lookup(key) {
      return guarded(join(entryDir(key), 'entry.json'), null, () => readEntry(key));
    },

    /**
     * Copies the report files of `key` into `reportsDir` and sets the entry's
     * modification time to now. Returns whether it did.
     * @param {string} key
     * @param {string} reportsDir
     */
    restore(key, reportsDir) {
      const dir = entryDir(key);
      return guarded(dir, false, async () => {
        await mkdir(reportsDir, { recursive: true });
        await cp(join(dir, 'reports'), reportsDir, { recursive: true });
        const now = new Date();
        await utimes(join(dir, 'entry.json'), now, now);
        return true;
      });
    },

    /**
     * Stores a pass and its report files (`path`, the file; `name`, its
     * collected name). The entry is written under another name and renamed
     * into place, so a reader sees a whole entry or none. When the key has an
     * entry already, that entry stays. Returns the key, or null when nothing
     * was stored.
     * @param {{ tree: string, stage: string, mode: string, target?: string | null, platform?: string | null,
     *   commit: string, result: { seconds: number, exit_code: number, reran: boolean },
     *   flakes: object[], quarantined: object[] }} pass
     * @param {{ path: string, name: string }[]} reports
     */
    store(pass, reports) {
      const { tree, stage, mode, commit, result, flakes, quarantined } = pass;
      // The key and the entry hold the same values: null for a run with no target or platform.
      const target = pass.target ?? null;
      const platform = pass.platform ?? null;
      const key = cacheKey({ tree, stage, mode, target, platform });
      const temporary = unfinished(key);
      return guarded(entryDir(key), null, async () => {
        try {
          await mkdir(join(temporary, 'reports'), { recursive: true });
          for (const report of reports) await cp(report.path, join(temporary, 'reports', report.name));
          const entry = {
            schema: CACHE_SCHEMA,
            key,
            tree,
            stage,
            mode,
            target,
            platform,
            commit,
            environment: hostname(),
            finished: new Date().toISOString(),
            result,
            flakes,
            quarantined,
          };
          await writeFile(join(temporary, 'entry.json'), `${JSON.stringify(entry, null, 2)}\n`);
          // A directory under the key's name with no usable entry.json is no
          // entry: it is removed and the rename is tried once more. A usable
          // entry there was stored by another run first, and stays.
          for (let attempt = 0; ; attempt++) {
            try {
              await rename(temporary, entryDir(key));
              return key;
            } catch (error) {
              if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
              if (await usable(key)) return key;
              if (attempt > 0) throw error;
              await discard(key);
            }
          }
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      });
    },

    /**
     * Removes the entry of `key`, if there is one. Returns whether the key has
     * no entry afterwards: false when the file system failed the removal.
     * @param {string} key
     */
    async remove(key) {
      const moved = await guarded(entryDir(key), false, () => moveAway(key));
      if (moved === false) return false;
      // The entry is out of the key's name already; a directory that is left
      // here is an unfinished removal, which removeOld deletes.
      if (moved) await guarded(moved, undefined, () => rm(moved, { recursive: true, force: true }));
      return true;
    },

    /**
     * Removes each entry whose entry.json was not modified for `keepDays`
     * days, each directory under a key's name that has no entry.json, and
     * each unfinished write or removal older than one day.
     */
    removeOld() {
      return guarded(results, undefined, async () => {
        let names;
        try {
          names = await readdir(results);
        } catch (error) {
          if (error.code === 'ENOENT') return;
          throw error;
        }
        const now = Date.now();
        for (const name of names) {
          const dir = join(results, name);
          if (KEY.test(name)) {
            await guarded(dir, undefined, async () => {
              let modified;
              try {
                modified = (await stat(join(dir, 'entry.json'))).mtimeMs;
              } catch (error) {
                if (error.code !== 'ENOENT') throw error;
                // No entry.json: another run removed the entry already, or the
                // directory is no entry. discard handles both.
                modified = 0;
              }
              if (now - modified > keepDays * DAY_MS) await discard(name);
            });
          } else if (name.startsWith(UNFINISHED)) {
            await guarded(dir, undefined, async () => {
              let modified;
              try {
                modified = (await stat(dir)).mtimeMs;
              } catch (error) {
                // Another run removed it already.
                if (error.code === 'ENOENT') return;
                throw error;
              }
              if (now - modified > DAY_MS) await rm(dir, { recursive: true, force: true });
            });
          }
        }
      });
    },
  };
}
