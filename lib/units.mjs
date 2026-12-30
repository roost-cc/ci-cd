// The units of a version 2 test stage (README "Units"): the stage's `units`
// declare a command that lists the units and a command that runs one unit.
// This module lists the units and checks their names, makes each unit's
// directory, runs one unit with its output held back, prints the unit's line,
// and runs a list of units a few at a time. For the result cache, it reads the
// files of a tree by the three classes of README "Units" and a unit's inputs:
// its inputs file or its V8 coverage. lib/stages.mjs decides whether a unit
// passed, by the rules of a test stage, and looks up and stores each unit's
// pass.
import { lstatSync, readlinkSync } from 'node:fs';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { digest } from './cache.mjs';
import { CHILD_OUTPUT_LIMIT } from './child-output.mjs';
import { git, strictUtf8 } from './git.mjs';
import { readV8Inputs } from './lang/v8-inputs.mjs';
import { fail } from './runner-error.mjs';
import { parseInputs } from './schemas.mjs';
import { secondsSince } from './time.mjs';

/**
 * Runs `units.list` and returns the names that it prints, one for each line
 * that is not empty. Fails when the command fails, prints no name or prints a
 * name twice, and when `units.whole_tree` names a unit that it did not print.
 * @param {{ list: string, whole_tree: string[] }} units the stage's `units`
 * @param {(command: string, vars?: object) => Promise<{ code: number, stdout: string, output: string }>} run
 */
export async function listUnits(units, run) {
  const listed = await run(units.list);
  if (listed.code !== 0) fail(`the unit list failed (${listed.code}): ${units.list}\n${listed.output}`);
  // A name that is not UTF-8 would reach the command changed (CI_CD_UNIT).
  const stdout = typeof listed.stdout === 'string' ? listed.stdout : strictUtf8(listed.stdout);
  if (stdout === null) fail(`the unit list printed a name that is not UTF-8: ${units.list}`);
  const names = stdout.split('\n').filter((line) => line !== '');
  if (names.length === 0) fail(`the unit list printed no unit: ${units.list}`);
  const twice = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
  if (twice.length > 0) fail(`the unit list printed a unit twice: ${twice.join(', ')}`);
  const unknown = units.whole_tree.filter((name) => !names.includes(name));
  if (unknown.length > 0) fail(`units.whole_tree names a unit that the unit list did not print: ${unknown.join(', ')}`);
  return names;
}

/**
 * The directory of the unit `name` of the stage `stage`, under the run's
 * reports directory: `<reports>/<stage>/units/<first 16 hex digits of the
 * SHA-256 of the name>`. A unit's name may hold any character; the hash makes
 * it one directory name.
 * @param {string} reportsDir
 * @param {string} stage
 * @param {string} name
 */
export function unitDirectory(reportsDir, stage, name) {
  return join(reportsDir, stage, 'units', digest(name).slice(0, 16));
}

/**
 * Checks that each directory from `root` down to `dir` (both included) is a
 * real directory: no symbolic link, so that nothing that this run reads,
 * writes or removes there is outside `root`. With `make`, a directory that is
 * missing is made. Throws an Error when one is not a real directory.
 * @param {string} root the run's reports directory
 * @param {string} dir a directory inside it, or `root` itself
 * @param {boolean} [make]
 */
export async function realDirectories(root, dir, make = false) {
  const below = relative(root, dir);
  if (below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) {
    throw new Error(`${dir} is not inside the run's reports directory ${root}`);
  }
  let at = root;
  for (const part of ['', ...below.split(sep).filter(Boolean)]) {
    at = join(at, part);
    let found = await lstat(at).catch((error) => (make && error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (!found) {
      await mkdir(at).catch((error) => (error.code === 'EEXIST' ? undefined : Promise.reject(error)));
      found = await lstat(at);
    }
    if (!found.isDirectory()) throw new Error(`${at} is not a directory of the run's own`);
  }
}

/**
 * Makes `dir`, a directory inside the run's reports directory `root`, new and
 * empty: whatever is there goes first, and each directory on the way must be
 * a real one (realDirectories). So a unit, or `list` before it, that left a
 * file, a directory or a symbolic link there has no effect.
 * @param {string} root
 * @param {string} dir
 */
export async function freshDirectory(root, dir) {
  await realDirectories(root, dirname(dir), true);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir);
}

/**
 * Runs `units.command` once for the unit `name`, in the new, empty directory
 * `dir` (freshDirectory, inside `root`, the run's reports directory), with
 * CI_CD_UNIT and CI_CD_UNIT_DIR set, in the user scope `scope` when it is
 * given. Resolves to the exit code, the output, the seconds and the scope's
 * number (null without a scope, or when the scope gave none).
 *
 * A scoped run that gave no number and did not exit 0 does not count: maybe
 * `systemd-run` itself failed and the command never ran, and a problem of the
 * scope must not decide the unit's verdict. The command then runs once more,
 * in a new, empty `dir` with no scope, and that run's result is the unit's.
 * @param {string} name
 * @param {string} dir unitDirectory
 * @param {{ command: string }} units
 * @param {(command: string, vars?: object, options?: { scope?: string }) => Promise<{ code: number, output: string, scope: string | null }>} run
 * @param {string} root
 * @param {string} [scope]
 */
export async function runUnit(name, dir, units, run, root, scope) {
  await freshDirectory(root, dir);
  const started = Date.now();
  const vars = { CI_CD_UNIT: name, CI_CD_UNIT_DIR: dir };
  let result = await run(units.command, vars, { scope });
  if (scope && !result.scope && result.code !== 0) {
    await freshDirectory(root, dir);
    result = await run(units.command, vars);
  }
  return { code: result.code, output: result.output, seconds: secondsSince(started), scope: result.scope ?? null };
}

/**
 * Prints the line of the unit `name`, `ci-cd: unit <name>: pass (<seconds> s)`
 * or `fail`, and after a failure the unit's whole output. One write, so the
 * output of another unit never comes between them.
 * @param {string} name
 * @param {boolean} passed
 * @param {{ seconds: number, output: string }} result runUnit
 */
export function printUnit(name, passed, { seconds, output }) {
  const line = `ci-cd: unit ${name}: ${passed ? 'pass' : 'fail'} (${seconds} s)\n`;
  process.stdout.write(passed ? line : `${line}${output}${output === '' || output.endsWith('\n') ? '' : '\n'}`);
}

/**
 * Calls `work` for each item of `items`, at most `size` at the same time, and
 * resolves when every call has ended. After a call throws, no call starts;
 * the pool waits for the calls that run, and then throws the first error, so
 * no work goes on after the caller has failed.
 * @template T
 * @param {T[]} items
 * @param {number} size
 * @param {(item: T) => Promise<void>} work
 */
export async function inPool(items, size, work) {
  let next = 0;
  /** @type {{ error: unknown } | null} */
  let failure = null;
  const worker = async () => {
    try {
      while (!failure && next < items.length) await work(items[next++]);
    } catch (error) {
      failure ??= { error };
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  if (failure) throw failure.error;
}

// The mode that git gives a symbolic link in a tree.
const SYMLINK_MODE = '120000';

// The whole output of git `args` in `cwd`, white space included; throws an
// Error when git fails. Git's list of a whole tree can be far over Node's
// default output limit.
function gitOutput(cwd, args) {
  const result = git(cwd, args, { maxBuffer: CHILD_OUTPUT_LIMIT, raw: true });
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

/**
 * The tracked files of `tree`, the tree of the checkout at `baseDir`, for the
 * keys of the units of a stage (README "The result cache"). Each file is in
 * one class: common (an input of every unit), discovered (it matches
 * `units.discovered`) or ignored (it matches `units.ignored` and not
 * `units.discovered`). The files of `fixed`, and each file outside `baseDir`,
 * are common, and so is each symbolic link when the stage sets
 * `units.inputs.recorder`. Starts `git ls-tree` once and `git ls-files` at
 * most twice.
 * Throws an Error when git fails.
 *
 * Returns `common`, the SHA-256 of the common files with git's hash of each
 * one's content and of the names of the discovered files; `hashOf(path)`,
 * git's hash of a file of the tree, or null when the tree has no such file;
 * and `tracked(files)`, the paths of `files` that the tree holds, each once,
 * in path order. A path is absolute, or taken from `baseDir`; the paths that
 * `hashOf` takes and `tracked` returns are taken from `baseDir`.
 * @param {string} baseDir the directory of .ci-cd.json
 * @param {string} tree
 * @param {{ discovered: string[], ignored: string[], inputs?: { recorder?: true } }} units the stage's `units`
 * @param {string[]} fixed the files that are always common, from `baseDir`
 */
export function unitFiles(baseDir, tree, units, fixed) {
  const [top, prefix = ''] = gitOutput(baseDir, ['rev-parse', '--show-toplevel', '--show-prefix']).split('\n');
  // git names the top with symlinks resolved; an absolute input may name it as baseDir does.
  const baseTop = resolve(
    baseDir,
    ...prefix
      .split('/')
      .filter(Boolean)
      .map(() => '..'),
  );
  // The path of a file from the top of the repo, or null for a path outside it.
  const fromTop = (file) => {
    const candidates = isAbsolute(file)
      ? [top, baseTop].map((root) => relative(root, file).split(sep).join('/'))
      : [posix.join(prefix, file)];
    return (
      candidates.find((path) => path !== '' && path !== '..' && !path.startsWith('../') && !isAbsolute(path)) ?? null
    );
  };
  // Each tracked file's mode and git's hash of its content: a change of the
  // executable bit, or of a file into a link to the same text, changes the
  // mode only.
  const hashes = new Map();
  for (const line of gitOutput(top, ['ls-tree', '-r', '-z', tree]).split('\0')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    hashes.set(line.slice(tab + 1), `${mode} ${oid}`);
  }
  // The paths from the top that a read of `file` (from baseDir, or absolute)
  // goes through: the path itself, each symbolic link on the way and the file
  // that it reaches. A tracked link holds only its target's name, so a change
  // to the target's content changes no hash of the link.
  const reads = (file) => [fromTop(file), ...resolution(resolve(baseDir, file)).map(fromTop)];
  const always = new Set(fixed.flatMap(reads));
  // The tracked files inside `baseDir` that match `pathspecs`; none for no
  // pathspec (git would list every file). A pathspec can reach outside
  // `baseDir` (`../`, `:(top)`, `:/`); a file there stays common.
  const matching = (pathspecs) =>
    pathspecs.length === 0
      ? []
      : gitOutput(baseDir, ['--glob-pathspecs', 'ls-files', '-z', '--full-name', '--', ...pathspecs])
          .split('\0')
          .filter((path) => path.startsWith(prefix) && hashes.has(path) && !always.has(path));
  // The record of opened files names the file at the end of a symbolic link,
  // never the link, so for a stage that sets `inputs.recorder` a change of
  // where a tracked link points would change no recorded input: each tracked
  // link is common there.
  const link = (path) => units.inputs?.recorder === true && hashes.get(path).startsWith(`${SYMLINK_MODE} `);
  const discovered = new Set(matching(units.discovered).filter((path) => !link(path)));
  const ignored = new Set(matching(units.ignored).filter((path) => !discovered.has(path) && !link(path)));
  const common = [...hashes.keys()].filter((path) => !discovered.has(path) && !ignored.has(path)).sort();
  const text = JSON.stringify({
    common: common.map((path) => [path, hashes.get(path)]),
    discovered: [...discovered].sort(),
  });
  return {
    common: digest(text),
    hashOf: (path) => hashes.get(posix.join(prefix, path)) ?? null,
    tracked: (files) =>
      [...new Set(files.flatMap(reads))]
        .filter((path) => path !== null && hashes.has(path))
        .map((path) => posix.relative(`/${prefix}`, `/${path}`))
        .sort(),
  };
}

// The links that a symbolic link may lead through before a read stops, as
// the system stops it (ELOOP).
const MAX_LINKS = 40;

// The absolute paths that a read of the absolute path `file` goes through:
// each symbolic link on the way, at its own path, and the path that it
// reaches at the end, also when nothing is there.
function resolution(file) {
  const through = [];
  let parts = file.split(sep).filter(Boolean);
  let at = sep;
  let links = 0;
  while (parts.length > 0) {
    const next = join(at, parts.shift());
    let found;
    try {
      found = lstatSync(next);
    } catch {
      through.push(join(next, ...parts));
      return through;
    }
    if (found.isSymbolicLink() && links < MAX_LINKS) {
      links += 1;
      through.push(next);
      parts = [...resolve(at, readlinkSync(next)).split(sep).filter(Boolean), ...parts];
      at = sep;
    } else {
      at = next;
    }
  }
  through.push(at);
  return through;
}

/**
 * The files of a unit's inputs file (ci-cd-inputs/v1) at `path`, or the
 * problem that makes it no valid inputs file.
 * @param {string} path
 * @returns {Promise<{ files: string[] } | { problem: string }>}
 */
export async function readInputsFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return {
      problem: error.code === 'ENOENT' ? 'it wrote no inputs file' : error.message,
    };
  }
  return parseInputs(text);
}

/**
 * The path of `path`, taken from the unit directory `dir`, when it names a
 * `kind` there that the run reaches with no symbolic link: each directory
 * from `root`, the run's reports directory, down to `dir` is a real one
 * (realDirectories), each directory of `path` below `dir` too, and the last
 * part is a regular file or a directory. Else null: nothing is there, a link
 * is on the way, it is another kind of file, or it is `dir` itself or outside
 * it. With no link on the way, the path names the same file after the run
 * removes other files of the unit and moves its reports into place.
 * @param {string} dir unitDirectory
 * @param {string} path
 * @param {'file' | 'directory'} kind
 * @param {string} [root]
 * @returns {Promise<string | null>}
 */
export async function unitPath(dir, path, kind, root = dir) {
  const target = resolve(dir, path);
  const below = relative(dir, target);
  if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) return null;
  try {
    await realDirectories(root, dir);
    await realDirectories(dir, dirname(target));
    const found = await lstat(target);
    return (kind === 'file' ? found.isFile() : found.isDirectory()) ? target : null;
  } catch {
    return null;
  }
}

/**
 * The reports of a unit at the paths `paths`, taken from its directory `dir`
 * inside the run's reports directory `root`: `files` maps each path that
 * names a regular file inside `dir` (unitPath), and no file of an earlier
 * path (no hard link to it either), to its path; `missing` lists the others.
 * A unit leaves each report as a file of its own.
 * @param {string} dir unitDirectory
 * @param {string[]} paths
 * @param {string} [root]
 * @returns {Promise<{ files: Map<string, string>, missing: string[] }>}
 */
export async function unitReportFiles(dir, paths, root = dir) {
  const files = new Map();
  const missing = [];
  const seen = new Set();
  for (const path of paths) {
    const file = await unitPath(dir, path, 'file', root);
    const identity =
      file &&
      (await lstat(file).then(
        (found) => `${found.dev}:${found.ino}`,
        () => null,
      ));
    if (!identity || seen.has(identity)) {
      missing.push(path);
    } else {
      seen.add(identity);
      files.set(path, file);
    }
  }
  return { files, missing };
}

/**
 * The files that the unit whose directory is `dir` read, by the stage's
 * `units.inputs`: its inputs file, or its directory of V8 coverage files,
 * which this removes after it has read it. Else the problem that makes them
 * no valid inputs. Each must be inside `dir` with no symbolic link on the way
 * from `root` (unitPath), and the coverage directory must not be or hold one
 * of `reports`, the paths of the unit's reports; else nothing is read or
 * removed. A removal that fails goes
 * to `failed`, the cache's failure handler, and does not change what this
 * returns.
 * @param {string} dir unitDirectory
 * @param {{ file?: string, v8_coverage?: string }} inputs the stage's `units.inputs`
 * @param {(path: string, error: Error) => void} failed
 * @param {string[]} [reports] unitReportFiles
 * @param {string} [root] the run's reports directory
 * @returns {Promise<{ files: string[] } | { problem: string }>}
 */
export async function readUnitInputs(dir, inputs, failed, reports = [], root = dir) {
  if (inputs.file !== undefined) {
    const file = await unitPath(dir, inputs.file, 'file', root);
    if (file !== null) return readInputsFile(file);
    if (!(await present(resolve(dir, inputs.file)))) return { problem: 'it wrote no inputs file' };
    return {
      problem: `its inputs file ${inputs.file} is not a file inside its directory`,
    };
  }
  const coverage = await unitPath(dir, inputs.v8_coverage, 'directory', root);
  if (coverage === null) {
    if (!(await present(resolve(dir, inputs.v8_coverage)))) return { problem: 'it wrote no V8 coverage' };
    return {
      problem: `its V8 coverage ${inputs.v8_coverage} is not a directory inside its directory`,
    };
  }
  if (reports.some((report) => report === coverage || report.startsWith(`${coverage}${sep}`))) {
    return {
      problem: `its V8 coverage ${inputs.v8_coverage} holds one of its reports`,
    };
  }
  const read = await readV8Inputs(coverage);
  await removeCacheDirectory(coverage, failed);
  return read;
}

// Whether something, a dangling symbolic link too, is at `path`.
async function present(path) {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Removes the directory `path`, which a step of the result cache made or
 * read. A removal that fails goes to `failed`, the cache's failures, so that
 * it never changes a verdict.
 * @param {string} path
 * @param {(path: string, error: Error) => void} failed
 */
export async function removeCacheDirectory(path, failed) {
  await rm(path, { recursive: true, force: true }).catch((error) => failed(path, error));
}
