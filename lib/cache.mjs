// The result cache: a stage's pass and its reports, stored under a key made
// from the checkout's tree and the options of the run. An entry is the
// directory <location>/results/<key>/, with entry.json and reports/. The cache
// is an aid, never a part of the verdict: an operation that fails on the file
// system reports the failure to `onFailure` and throws nothing, and a lookup
// that fails finds no entry.
//
// Every checkout and entry point on the machine shares the directory. A write
// goes to a directory of another name and is renamed into place, so a reader
// sees a whole entry or none. A change to a key's directory that is in place
// (a repair, a removal) holds the cache's kernel lock. entry.json names each report
// with the SHA-256 of its content, so a restore takes only the reports of the
// entry that the lookup read.
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { withFileLock } from './file-lock.mjs';
import { git } from './git.mjs';
import { CACHE_SCHEMA, SHA256_HEX, TEST_STAGES, validateCacheEntry } from './schemas.mjs';
import { DAY_MS } from './time.mjs';

export { CACHE_SCHEMA };
// The stages whose pass the cache stores. Never stored: setup, which prepares
// the checkout; coverage, which compares with the base, outside the tree;
// vulns, which reads the advisory database.
export const STORED_STAGES = new Set(['lint', 'typecheck', ...TEST_STAGES]);
const KEY_FORMAT = 1;
// A write or a removal in progress: a directory beside the entries.
const UNFINISHED = '.tmp-';
// The file that the cache's kernel lock is taken on, in the cache's location.
const LOCK_FILE = 'lock';

// An entry that the cache cannot use: it counts as no entry.
class UnusableEntry extends Error {}

const digest = (data) => createHash('sha256').update(data).digest('hex');

/**
 * The key of a stage: the SHA-256, as hex, of the JSON text of its parts in a
 * fixed order. `target` and `platform` are null when the run has none.
 * @param {{ tree: string, stage: string, mode: string, target?: string | null, platform?: string | null }} parts
 */
export function cacheKey({ tree, stage, mode, target = null, platform = null }) {
  const text = JSON.stringify({ format: KEY_FORMAT, tree, stage, mode, target, platform });
  return digest(text);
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

// Why a schema-valid entry is not a pass of `key`, or null when it is one.
function entryProblem(entry, key) {
  if (entry.key !== key || cacheKey(entry) !== key) {
    return 'its key is not the key of its tree, stage, mode, target and platform';
  }
  if (!STORED_STAGES.has(entry.stage)) return `the cache stores no pass of the stage ${entry.stage}`;
  // Only a test stage passes with a failed command: a failed test that is quarantined.
  if (!TEST_STAGES.has(entry.stage) && (entry.result.exit_code !== 0 || entry.result.reran)) {
    return `a pass of ${entry.stage} exits 0 and never runs again`;
  }
  const other =
    entry.flakes.find((test) => test.stage !== entry.stage) ??
    entry.quarantined.find((test) => test.stage !== entry.stage);
  if (other) return `it lists a test of the stage ${other.stage}`;
  if (new Set(entry.reports.map((report) => report.name)).size !== entry.reports.length) {
    return 'it names a report twice';
  }
  return null;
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

  // Runs `action` while this process holds the cache's kernel lock, on the file
  // <location>/lock. Every change to an entry in place takes it, so two runs
  // never change one key at once. The file stays.
  async function locked(action) {
    await mkdir(results, { recursive: true });
    return withFileLock(join(location, LOCK_FILE), action);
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

  // The entry.json in the directory `dir` of `key`, or null when it has none:
  // a directory under the key's name without one was left by an earlier fault,
  // and is no entry. An entry.json that does not parse, that its schema
  // refuses, or that is no pass of `key` (another version of ci-cd or a hand
  // edit wrote it) throws an UnusableEntry.
  async function readEntryAt(dir, key) {
    let text;
    try {
      text = await readFile(join(dir, 'entry.json'), 'utf8');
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
    const problem = errors.length > 0 ? errors.join('; ') : entryProblem(entry, key);
    if (problem) throw new UnusableEntry(`not a ${CACHE_SCHEMA} entry of key ${key}: ${problem}`);
    return entry;
  }

  // The content of each report that `entry` names, from the directory `dir`.
  // A report that is missing, that is not a plain file, or whose content is
  // not the content that entry.json names throws an UnusableEntry.
  async function readReports(dir, entry) {
    const reports = [];
    for (const { name, sha256 } of entry.reports) {
      const path = join(dir, 'reports', name);
      const found = await lstat(path).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!found?.isFile()) throw new UnusableEntry(`${path}: the report that entry.json names is not a file`);
      const data = await readFile(path);
      if (digest(data) !== sha256) throw new UnusableEntry(`${path}: the report differs from the one entry.json names`);
      reports.push({ name, data });
    }
    return reports;
  }

  // Whether the key's directory holds an entry that the cache can use, with
  // every report that it names.
  async function usable(key) {
    try {
      const entry = await readEntryAt(entryDir(key), key);
      if (!entry) return false;
      await readReports(entryDir(key), entry);
      return true;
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
      return guarded(join(entryDir(key), 'entry.json'), null, () => readEntryAt(entryDir(key), key));
    },

    /**
     * Writes the reports of `entry`, which lookup returned, into the new
     * directory `reportsDir`, and sets the entry's modification time to now.
     * Each report must have the content that the entry names, so the reports
     * are those of this entry, also when another run replaced it after the
     * lookup. The reports go to a directory of another name first, so a restore
     * that fails leaves nothing at `reportsDir`. Returns whether it restored.
     * @param {{ key: string, reports: { name: string, sha256: string }[] }} entry
     * @param {string} reportsDir
     */
    async restore(entry, reportsDir) {
      const dir = entryDir(entry.key);
      const temporary = `${reportsDir}.restore-${randomBytes(4).toString('hex')}`;
      const restored = await guarded(dir, false, async () => {
        try {
          const reports = await readReports(dir, entry);
          await mkdir(temporary, { recursive: true });
          for (const report of reports) await writeFile(join(temporary, report.name), report.data);
          await rename(temporary, reportsDir);
          return true;
        } finally {
          // The run made these files itself, so it can remove them.
          await rm(temporary, { recursive: true, force: true }).catch(() => {});
        }
      });
      if (restored) {
        const now = new Date();
        await guarded(join(dir, 'entry.json'), undefined, () => utimes(join(dir, 'entry.json'), now, now));
      }
      return restored;
    },

    /**
     * Stores a pass and the report files in `reportsDir` (none when it is
     * null), under their names. The entry is written under another name and
     * renamed into place, so a reader sees a whole entry or none. When the key
     * has a usable entry already, that entry stays; an unusable one is
     * replaced. Returns the key, or null when nothing was stored.
     * @param {{ tree: string, stage: string, mode: string, target?: string | null, platform?: string | null,
     *   commit: string, result: { seconds: number, exit_code: number, reran: boolean },
     *   flakes: object[], quarantined: object[] }} pass
     * @param {string | null} reportsDir
     */
    store(pass, reportsDir) {
      const { tree, stage, mode, commit, result, flakes, quarantined } = pass;
      // The key and the entry hold the same values: null for a run with no target or platform.
      const target = pass.target ?? null;
      const platform = pass.platform ?? null;
      const key = cacheKey({ tree, stage, mode, target, platform });
      const temporary = unfinished(key);
      return guarded(entryDir(key), null, async () => {
        try {
          await mkdir(join(temporary, 'reports'), { recursive: true });
          const reports = [];
          for (const name of reportsDir ? (await readdir(reportsDir)).sort() : []) {
            const data = await readFile(join(reportsDir, name));
            await writeFile(join(temporary, 'reports', name), data);
            reports.push({ name, sha256: digest(data) });
          }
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
            reports,
          };
          await writeFile(join(temporary, 'entry.json'), `${JSON.stringify(entry, null, 2)}\n`);
          try {
            await rename(temporary, entryDir(key));
            return key;
          } catch (error) {
            if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
          }
          // The key has a directory. Under the cache's lock, nobody else removes
          // or replaces it: a usable entry there stays, and an unusable one is
          // replaced. A run without the lock can only put a whole entry into
          // an empty place, so when the rename fails again, that run's entry
          // stays.
          return await locked(async () => {
            if (await usable(key)) return key;
            await discard(key);
            try {
              await rename(temporary, entryDir(key));
            } catch (error) {
              if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
            }
            return key;
          });
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      });
    },

    /**
     * Removes the entry of `key`, if there is one. Returns the entry that it
     * removed, null when the key had no usable entry, or false when the file
     * system failed the removal.
     * @param {string} key
     */
    remove(key) {
      return guarded(entryDir(key), false, () =>
        locked(async () => {
          const moved = await moveAway(key);
          if (!moved) return null;
          // The entry is out of the key's name already; a directory that is
          // left here is an unfinished removal, which removeOld deletes.
          const removed = await readEntryAt(moved, key).catch(() => null);
          await guarded(moved, undefined, () => rm(moved, { recursive: true, force: true }));
          return removed;
        }),
      );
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
          if (SHA256_HEX.test(name)) {
            await guarded(dir, undefined, () =>
              locked(async () => {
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
              }),
            );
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
