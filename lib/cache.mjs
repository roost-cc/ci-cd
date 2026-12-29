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
//
// The pass of one unit of a test stage is an entry too, under a key made from
// the unit's inputs (unitKey). The inputs are known only after a unit ran, so
// the cache keeps each list of inputs that a unit's runs produced, as the file
// <location>/units/<unit id>/<name>.json, and a lookup tries the key of each
// list. The name is random, and is part of the key: a list that the cache
// cannot read is removed, so the passes under its key are never found again,
// even when the same list is written again later.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  lutimes,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { withFileLock } from './file-lock.mjs';
import { git } from './git.mjs';
import { CACHE_SCHEMA, INPUTS_SCHEMA, SHA256_HEX, TEST_STAGES, parseInputs, validateCacheEntry } from './schemas.mjs';
import { DAY_MS, isInstant } from './time.mjs';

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
// A list of a unit's inputs: 64 random hex digits, and .json.
const LIST_EXTENSION = '.json';
const isListFile = (name) => name.endsWith(LIST_EXTENSION) && SHA256_HEX.test(name.slice(0, -LIST_EXTENSION.length));
// A new name for a list of inputs.
const newListName = () => `${randomBytes(32).toString('hex')}${LIST_EXTENSION}`;
// How a list is opened: never through a symbolic link, and never waiting for
// a writer, as an open of a named pipe would.
const LIST_OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// An entry that the cache cannot use: it counts as no entry, and a store
// replaces it.
class UnusableEntry extends Error {}

// The errors of a path inside an entry that has the wrong kind of file there,
// or a file that the run may not read: damage that stays, so the entry is
// unusable. Other errors, such as a full disk or an I/O fault, may pass, and
// the entry stays.
const DAMAGE = new Set(['EISDIR', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);

// Throws `error` as an UnusableEntry when it is damage, else as it is.
function damaged(error) {
  if (DAMAGE.has(error.code)) throw new UnusableEntry(error.message);
  throw error;
}

/**
 * The report files of a pass of a stage, by their collected names: `required`
 * holds each report that a pass collects, and `retried` each first-run report
 * that a stage that ran again keeps beside them. Both are empty for a stage
 * that collects no report.
 * @typedef {{ required: string[], retried: string[] }} ReportNames
 */

/**
 * The SHA-256 of `data`, as hex.
 * @param {string} data
 */
export const digest = (data) => createHash('sha256').update(data).digest('hex');

/**
 * The key of a stage: the SHA-256, as hex, of the JSON text of its parts in a
 * fixed order. `target` and `platform` are null when the run has none.
 * @param {{ tree: string, stage: string, mode: string, target?: string | null, platform?: string | null }} parts
 */
export function cacheKey({ tree, stage, mode, target = null, platform = null }) {
  const text = JSON.stringify({
    format: KEY_FORMAT,
    tree,
    stage,
    mode,
    target,
    platform,
  });
  return digest(text);
}

// The format of a unit's id and keys.
const UNIT_KEY_FORMAT = 3;

/**
 * The id of a unit: the SHA-256, as hex, of the JSON text of the parts that
 * every key of the unit shares. `target` and `platform` are null when the run
 * has none.
 * @param {{ project: string, stage: string, unit: string, mode: string, target?: string | null, platform?: string | null }} parts
 */
export function unitId({ project, stage, unit, mode, target = null, platform = null }) {
  return digest(
    JSON.stringify({
      format: UNIT_KEY_FORMAT,
      project,
      stage,
      unit,
      mode,
      target,
      platform,
    }),
  );
}

/**
 * The key of a pass of the unit `id`. The list form: `list`, the file name of
 * the list of inputs (cache.lists), `common`, the hash of the files that are
 * inputs of every unit, and `files`, each input of the
 * unit as [path, git's hash of its content in this tree, or null when the
 * tree has no such file], in path order. The tree form: `tree`, the whole
 * tree, for a unit whose inputs are not known.
 * @param {string} id unitId
 * @param {{ list: string, common: string, files: [string, string | null][] } | { tree: string }} parts
 */
export function unitKey(id, parts) {
  const text =
    'tree' in parts
      ? JSON.stringify({ format: UNIT_KEY_FORMAT, id, tree: parts.tree })
      : JSON.stringify({
          format: UNIT_KEY_FORMAT,
          id,
          list: parts.list,
          common: parts.common,
          files: parts.files,
        });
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

/**
 * The fields that an entry must hold to be the pass that a caller asks for:
 * each field of the entry must equal the value here. The key of a unit's pass
 * is made from inputs that the entry does not hold, so the caller names the
 * unit's `stage`, `unit`, `mode`, `target` and `platform`, and the `tree` for
 * a key of the tree. WHOLE_STAGE asks for the pass of a whole stage, whose key
 * the cache checks against the entry's own fields.
 * @typedef {Record<string, string | null | undefined>} Identity
 */
/** @type {Identity} */
export const WHOLE_STAGE = { unit: undefined };

// Why a schema-valid entry is not a pass of `key`, or null when it is one.
// With `names` (ReportNames), the entry must list each required report, and no
// report that a pass of the stage does not collect. With `identity`, its
// fields must be those of the pass that the caller asks for.
function entryProblem(entry, key, names, identity) {
  if (entry.key !== key) return `its key is ${entry.key}`;
  if (entry.unit === undefined && cacheKey(entry) !== key) {
    return 'its key is not the key of its tree, stage, mode, target and platform';
  }
  const differs = Object.keys(identity ?? {}).find((field) => entry[field] !== identity[field]);
  const shown = (value) => (value === undefined ? 'none' : JSON.stringify(value));
  if (differs) return `its ${differs} is ${shown(entry[differs])}, not ${shown(identity[differs])}`;
  if (!STORED_STAGES.has(entry.stage)) return `the cache stores no pass of the stage ${entry.stage}`;
  if (!isInstant(entry.finished)) return `its finished time ${entry.finished} is no real time`;
  const { exit_code: exitCode, reran } = entry.result;
  // A pass ran the stage's commands, so it has their exit code.
  if (exitCode === null) return 'it has no exit code';
  // Only a test stage passes with a failed command: a failed test that is quarantined.
  if (!TEST_STAGES.has(entry.stage) && (exitCode !== 0 || reran)) {
    return `a pass of ${entry.stage} exits 0 and never runs again`;
  }
  if (exitCode !== 0 && entry.quarantined.length === 0) {
    return `a pass of ${entry.stage} that exits ${exitCode} needs a failed test that is quarantined`;
  }
  // A flake failed and then passed, so the stage ran again.
  if (entry.flakes.length > 0 && !reran) return 'it lists a flake of a stage that did not run again';
  const other =
    entry.flakes.find((test) => test.stage !== entry.stage) ??
    entry.quarantined.find((test) => test.stage !== entry.stage);
  if (other) return `it lists a test of the stage ${other.stage}`;
  const listed = entry.reports.map((report) => report.name);
  if (new Set(listed).size !== listed.length) return 'it names a report twice';
  if (names) {
    const missing = names.required.filter((name) => !listed.includes(name));
    if (missing.length > 0) return `it lacks the report ${missing.join(', ')}`;
    const collected = new Set([...names.required, ...(reran ? names.retried : [])]);
    const other = listed.filter((name) => !collected.has(name));
    if (other.length > 0)
      return `it names the report ${other.join(', ')}, which a pass of ${entry.stage} does not keep`;
  }
  return null;
}

// The `allowed` of an operation that its caller does not limit.
const always = () => true;

/**
 * The cache at `location`. Each operation calls `onFailure(path, error)` when
 * the file system fails it, and then returns as if nothing were stored. An
 * operation that changes the cache or marks an entry as used takes
 * `allowed()`, which it calls just before the change, with the cache's lock
 * held where the change takes it: when it returns false, the operation
 * changes nothing and returns as if nothing were there. So a caller can stop
 * a change at the moment it happens, for example when its checkout changed
 * while it waited for the lock.
 * @param {{ location: string, keepDays: number }} config
 * @param {(path: string, error: Error) => void} onFailure
 */
export function openCache({ location, keepDays }, onFailure) {
  const results = join(location, 'results');
  // The lists of the units' inputs: <location>/units/<unit id>/<list>.json.
  const units = join(location, 'units');
  const entryDir = (key) => join(results, key);

  // A name beside the entries for a write in progress or a removal in progress.
  const unfinished = (name) => join(results, `${UNFINISHED}${name}-${process.pid}-${randomBytes(4).toString('hex')}`);

  // The directory of the lists of the unit `id`. Throws when that directory,
  // or the directory of all units, is there and is not a real directory: a
  // symbolic link there would take a read, a write or a removal of lists out
  // of the cache's location.
  async function listDir(id) {
    for (const path of [units, join(units, id)]) {
      const found = await lstat(path).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
      if (found && !found.isDirectory()) throw new Error(`${path} is not a directory`);
    }
    return join(units, id);
  }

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
  // refuses, that is no pass of `key` (another version of ci-cd or a hand
  // edit wrote it), that lists other reports than `names` (ReportNames,
  // when given), or whose fields are not those of `identity` (Identity, when
  // given), throws an UnusableEntry; so does damage (DAMAGE), such as a
  // file under the key's name or a directory as entry.json.
  async function readEntryAt(dir, key, names, identity = null) {
    let text;
    try {
      text = await readFile(join(dir, 'entry.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      damaged(error);
    }
    let entry;
    try {
      entry = JSON.parse(text);
    } catch (error) {
      throw new UnusableEntry(error.message);
    }
    const errors = await validateCacheEntry(entry);
    const problem = errors.length > 0 ? errors.join('; ') : entryProblem(entry, key, names, identity);
    if (problem) throw new UnusableEntry(`not a ${CACHE_SCHEMA} entry of key ${key}: ${problem}`);
    return entry;
  }

  // The content of each report that `entry` names, from the directory `dir`.
  // A report that is missing, that is not a plain file, that the run may not
  // read, or whose content is not the content that entry.json names throws an
  // UnusableEntry.
  async function readReports(dir, entry) {
    const reports = [];
    for (const { name, sha256 } of entry.reports) {
      const path = join(dir, 'reports', name);
      const found = await lstat(path).catch((error) => (error.code === 'ENOENT' ? null : damaged(error)));
      if (!found?.isFile()) throw new UnusableEntry(`${path}: the report that entry.json names is not a file`);
      const data = await readFile(path).catch(damaged);
      if (digest(data) !== sha256) throw new UnusableEntry(`${path}: the report differs from the one entry.json names`);
      reports.push({ name, data });
    }
    return reports;
  }

  // Whether the key's directory holds an entry that the cache can use, with
  // every report that it names, the reports of `names` and the fields of
  // `identity`.
  async function usable(key, names, identity) {
    try {
      const entry = await readEntryAt(entryDir(key), key, names, identity);
      if (!entry) return false;
      await readReports(entryDir(key), entry);
      return true;
    } catch (error) {
      if (error instanceof UnusableEntry) return false;
      throw error;
    }
  }

  // Whether a rename into the key's name failed because something is there: a
  // directory that is not empty, or a file.
  const occupied = (error) => ['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code);

  // The entry part of removeOld.
  function removeOldEntries() {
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
                if (error.code !== 'ENOENT' && !DAMAGE.has(error.code)) throw error;
                // No entry.json that the run can reach: another run removed
                // the entry already, or what is there is no entry. discard
                // handles both.
                modified = 0;
              }
              if (now - modified > keepDays * DAY_MS) await discard(name);
            }),
          );
        } else if (name.startsWith(UNFINISHED)) {
          await removeIfOlder(dir, now - DAY_MS);
        }
      }
    });
  }

  // Removes the file or directory `path` when it was last modified before
  // `limit` (ms). A path that another run removed already is no failure.
  function removeIfOlder(path, limit) {
    return guarded(path, undefined, async () => {
      let modified;
      try {
        modified = (await lstat(path)).mtimeMs;
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      if (modified < limit) await rm(path, { recursive: true, force: true });
    });
  }

  // The list part of removeOld: each list that no run used for keepDays days,
  // each unfinished list older than one day, and each unit's directory that is
  // then empty. Under the lock, so writeList never writes into a directory
  // that is being removed.
  function removeOldLists() {
    return guarded(units, undefined, async () => {
      const root = await lstat(units).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
      if (!root) return;
      // A symbolic link here would take the removal out of the cache's location.
      if (!root.isDirectory()) throw new Error(`${units} is not a directory`);
      let ids;
      try {
        ids = await readdir(units);
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      const now = Date.now();
      for (const name of ids.filter((name) => name.startsWith(UNFINISHED)))
        await removeIfOlder(join(units, name), now - DAY_MS);
      for (const id of ids.filter((name) => SHA256_HEX.test(name))) {
        const dir = join(units, id);
        await guarded(dir, undefined, () =>
          locked(async () => {
            let names;
            try {
              names = await readdir(await listDir(id));
            } catch (error) {
              // Another run removed the unit's directory after this run listed the ids.
              if (error.code === 'ENOENT') return;
              throw error;
            }
            for (const name of names) {
              if (isListFile(name)) await removeIfOlder(join(dir, name), now - keepDays * DAY_MS);
              else if (name.startsWith(UNFINISHED)) await removeIfOlder(join(dir, name), now - DAY_MS);
            }
            await rmdir(dir).catch((error) => {
              if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error;
            });
          }),
        );
      }
    });
  }

  // The list of inputs in the file `path`: its text, its files and the time it
  // was last used (its modification time); null when it is gone. A list that
  // is no regular file (a symbolic link, a named pipe), that the run may not
  // read, that does not parse, or that is no ci-cd-inputs/v1 list throws an
  // UnusableEntry.
  async function readList(path) {
    let handle;
    try {
      handle = await open(path, LIST_OPEN);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      damaged(error);
    }
    try {
      const found = await handle.stat();
      if (!found.isFile()) throw new UnusableEntry(`${path}: the list of inputs is no regular file`);
      const text = await handle.readFile('utf8');
      const list = await parseInputs(text);
      if (!('files' in list)) throw new UnusableEntry(`${path}: ${list.problem}`);
      return { text, files: list.files, used: found.mtimeMs };
    } catch (error) {
      if (error instanceof UnusableEntry) throw error;
      return damaged(error);
    } finally {
      await handle.close();
    }
  }

  // The lists of the unit `id` (readList), each `{ name, text, files, used }`,
  // and `unusable`, the names of the files there that have the name of a list
  // and are no list; each of those goes to onFailure. None when the unit has
  // no directory. Throws when the directory cannot be read.
  async function readLists(id) {
    let names;
    try {
      names = await readdir(await listDir(id));
    } catch (error) {
      if (error.code === 'ENOENT') return { found: [], unusable: [] };
      throw error;
    }
    const found = [];
    const unusable = [];
    for (const name of names.filter(isListFile)) {
      const path = join(units, id, name);
      try {
        const read = await readList(path);
        if (read) found.push({ name, ...read });
      } catch (error) {
        if (!(error instanceof UnusableEntry)) throw error;
        onFailure(path, error);
        unusable.push(name);
      }
    }
    return { found, unusable };
  }

  // Takes every list of the unit `id` out of use: its directory is renamed to
  // an unfinished name beside it (the directory of all units, when that is no
  // real directory, to one beside the entries), which removeOld deletes when
  // this removal stops part way, and removed. So no pass under the key of one
  // of those lists is found again, even when the directory could be read again
  // later. A directory keeps its parent: a move to another one needs write
  // access to the directory itself. Under the lock.
  async function forgetLists(id) {
    const root = await lstat(units).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (!root) return;
    const path = root.isDirectory() ? join(units, id) : units;
    const moved = root.isDirectory()
      ? join(units, `${UNFINISHED}${id}-${process.pid}-${randomBytes(4).toString('hex')}`)
      : unfinished('units');
    try {
      await rename(path, moved);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    await guarded(moved, undefined, () => rm(moved, { recursive: true, force: true }));
  }

  // Removes the files `names` of the unit `id`, which have the name of a list
  // and are no list (readLists), so that no pass under their keys is found
  // again; when one cannot be removed, every list of the unit goes. Under the
  // lock.
  async function dropUnusable(id, names) {
    try {
      for (const name of names)
        await rm(join(await listDir(id), name), {
          recursive: true,
          force: true,
        });
    } catch (error) {
      onFailure(join(units, id), error);
      await forgetLists(id);
    }
  }

  return {
    /**
     * The entry.json of `key`, or null when there is none or it cannot be
     * read. The entry must list the reports of `names`, and be the pass that
     * `identity` names: by default, the pass of a whole stage.
     * @param {string} key
     * @param {ReportNames | null} names
     * @param {Identity} [identity]
     */
    lookup(key, names, identity = WHOLE_STAGE) {
      return guarded(join(entryDir(key), 'entry.json'), null, () => readEntryAt(entryDir(key), key, names, identity));
    },

    /**
     * Writes the reports of `entry`, which lookup returned, into the new
     * directory `reportsDir`, and sets the entry's modification time to now.
     * Both happen under the cache's lock, and only while the key still holds
     * that same entry: after another run removed or replaced it, the restore
     * restores nothing, marks nothing, and reports no failure. The reports go
     * to a directory of another name first, so a restore that fails leaves
     * nothing at `reportsDir`. Returns whether it restored.
     * @param {object} entry
     * @param {string} reportsDir
     * @param {() => boolean} [allowed]
     */
    async restore(entry, reportsDir, allowed = always) {
      const dir = entryDir(entry.key);
      const temporary = `${reportsDir}.restore-${randomBytes(4).toString('hex')}`;
      return guarded(dir, false, async () => {
        try {
          const reports = await locked(async () => {
            if (!allowed()) return null;
            const current = await readEntryAt(dir, entry.key, null).catch((error) => {
              if (error instanceof UnusableEntry) return null;
              throw error;
            });
            if (JSON.stringify(current) !== JSON.stringify(entry)) return null;
            const read = await readReports(dir, entry);
            const now = new Date();
            await guarded(join(dir, 'entry.json'), undefined, () => utimes(join(dir, 'entry.json'), now, now));
            return read;
          });
          if (!reports) return false;
          await mkdir(temporary, { recursive: true });
          for (const report of reports) await writeFile(join(temporary, report.name), report.data);
          await rename(temporary, reportsDir);
          return true;
        } finally {
          // The run made these files itself, so it can remove them.
          await rm(temporary, { recursive: true, force: true }).catch(() => {});
        }
      });
    },

    /**
     * Stores a pass and the report files in `reportsDir` (none when it is
     * null), under their names. The entry is written under another name and
     * renamed into place, so a reader sees a whole entry or none. When the key
     * has a usable entry already, with the reports of `names` and the fields
     * of `identity`, that entry stays; anything else under the key's name is
     * replaced. Returns the key, or null when nothing was stored. The pass of
     * one unit names the `unit`, gives its `key` (unitKey) and its `identity`;
     * a whole stage's key is made here.
     * @param {{ tree: string, stage: string, mode: string, target?: string | null, platform?: string | null,
     *   unit?: string, key?: string,
     *   commit: string, result: { seconds: number, exit_code: number, reran: boolean },
     *   flakes: object[], quarantined: object[] }} pass
     * @param {string | null} reportsDir
     * @param {ReportNames} names
     * @param {Identity} [identity]
     * @param {() => boolean} [allowed]
     */
    store(pass, reportsDir, names, identity = WHOLE_STAGE, allowed = always) {
      const { tree, stage, mode, unit, commit, result, flakes, quarantined } = pass;
      // The key and the entry hold the same values: null for a run with no target or platform.
      const target = pass.target ?? null;
      const platform = pass.platform ?? null;
      const key = unit === undefined ? cacheKey({ tree, stage, mode, target, platform }) : pass.key;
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
            ...(unit === undefined ? {} : { unit }),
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
          if (!allowed()) return null;
          try {
            await rename(temporary, entryDir(key));
            return key;
          } catch (error) {
            if (!occupied(error)) throw error;
          }
          // The key's name is taken. Under the cache's lock, nobody else
          // removes or replaces it: a usable entry there stays, and anything
          // else is replaced. A run without the lock can only put a whole
          // entry into an empty place, so when the rename fails again, that
          // run's entry stays.
          return await locked(async () => {
            if (!allowed()) return null;
            if (await usable(key, names, identity)) return key;
            await discard(key);
            try {
              await rename(temporary, entryDir(key));
            } catch (error) {
              if (!occupied(error)) throw error;
            }
            return key;
          });
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      });
    },

    /**
     * The lists of inputs that the runs of the unit `id` produced, the most
     * recently used first: each `{ name, files }`, the list's file name and
     * its paths. A file with the name of a list that is no regular file, that
     * the run may not read, or that is no valid list, is a failure and is
     * removed, so that the passes under its key are never found again; so is
     * the whole directory of the unit's lists when it cannot be read.
     * @param {string} id unitId
     * @returns {Promise<{ name: string, files: string[] }[]>}
     */
    lists(id) {
      return guarded(join(units, id), [], async () => {
        let read;
        try {
          read = await readLists(id);
        } catch (error) {
          await locked(() => forgetLists(id));
          throw error;
        }
        if (read.unusable.length > 0) await locked(() => dropUnusable(id, read.unusable));
        return read.found.sort((a, b) => b.used - a.used).map(({ name, files }) => ({ name, files }));
      });
    },

    /**
     * Keeps the list of inputs `files` of the unit `id`, and marks it as used
     * now. When the unit has that list already, the list is marked; else the
     * list is written under a new name (under another name first, and renamed
     * into place). So a run that reuses a pass found by a list marks the list,
     * and a list that another run removed after the lookup comes back under a
     * new name, under whose key no pass is stored yet. Returns the list's file
     * name, or null when the file system failed.
     * @param {string} id unitId
     * @param {string[]} files
     * @param {() => boolean} [allowed]
     */
    writeList(id, files, allowed = always) {
      const dir = join(units, id);
      const text = `${JSON.stringify({ schema: INPUTS_SCHEMA, files })}\n`;
      return guarded(dir, null, () =>
        // Under the lock: removeOld does not remove the unit's directory between the mkdir and the rename.
        locked(async () => {
          if (!allowed()) return null;
          const { found, unusable } = await readLists(id);
          if (unusable.length > 0) await dropUnusable(id, unusable);
          const same = found.find((list) => list.text === text);
          if (same) {
            const now = new Date();
            await lutimes(join(dir, same.name), now, now);
            return same.name;
          }
          const name = newListName();
          const temporary = join(dir, `${UNFINISHED}${name}-${process.pid}-${randomBytes(4).toString('hex')}`);
          try {
            await mkdir(await listDir(id), { recursive: true });
            await writeFile(temporary, text);
            await rename(temporary, join(dir, name));
            return name;
          } finally {
            await rm(temporary, { force: true });
          }
        }),
      );
    },

    /**
     * Removes every list of inputs of the unit `id`, while `allowed()`, so
     * that no pass under the key of one of them is found again. Returns
     * whether it did; false also when the file system failed.
     * @param {string} id unitId
     * @param {() => boolean} [allowed]
     */
    dropLists(id, allowed = always) {
      return guarded(join(units, id), false, () =>
        locked(async () => {
          if (!allowed()) return false;
          await forgetLists(id);
          return true;
        }),
      );
    },

    /**
     * Removes the entry of `key`, if there is one. Returns the entry that it
     * removed, when it is the pass that `identity` names (by default, the pass
     * of a whole stage); null when the key had none, or had one that cannot
     * be read or is no such pass, which goes to onFailure and is removed all
     * the same; or false when the file system failed the removal.
     * @param {string} key
     * @param {Identity} [identity]
     * @param {() => boolean} [allowed]
     */
    remove(key, identity = WHOLE_STAGE, allowed = always) {
      return guarded(entryDir(key), false, () =>
        locked(async () => {
          if (!allowed()) return null;
          // Read in place, under the lock: what the key holds is what goes.
          let removed = null;
          try {
            removed = await readEntryAt(entryDir(key), key, null, identity);
          } catch (error) {
            // A missing entry.json is no entry; one that cannot be read, or
            // that is no pass of `identity`, is a failure, and is no pass
            // that this removal names.
            onFailure(join(entryDir(key), 'entry.json'), error);
          }
          const moved = await moveAway(key);
          if (!moved) return null;
          // The entry is out of the key's name already; a directory that is
          // left here is an unfinished removal, which removeOld deletes.
          await guarded(moved, undefined, () => rm(moved, { recursive: true, force: true }));
          return removed;
        }),
      );
    },

    /**
     * Removes each entry whose entry.json was not modified for `keepDays`
     * days, each directory or file under a key's name that has no entry.json,
     * and each unfinished write or removal older than one day; then each list
     * of inputs that no run used for `keepDays` days, each unfinished list
     * older than one day, and each unit's directory that is left empty.
     */
    async removeOld() {
      await removeOldEntries();
      await removeOldLists();
    },
  };
}
