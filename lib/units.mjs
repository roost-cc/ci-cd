// The units of a version 2 test stage (README "Units"): the stage's `units`
// declare a command that lists the units and a command that runs one unit.
// This module lists the units and checks their names, makes each unit's
// directory, runs one unit with its output held back, prints the unit's line,
// and runs a list of units a few at a time. lib/stages.mjs decides whether a
// unit passed, by the rules of a test stage.
import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { fail } from './runner-error.mjs';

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
  const names = listed.stdout.split('\n').filter((line) => line !== '');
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
  return join(reportsDir, stage, 'units', createHash('sha256').update(name).digest('hex').slice(0, 16));
}

/**
 * Runs `units.command` once for the unit `name`, in the new, empty directory
 * `dir`, with CI_CD_UNIT and CI_CD_UNIT_DIR set. Resolves to the exit code,
 * the output and the seconds.
 * @param {string} name
 * @param {string} dir unitDirectory
 * @param {{ command: string }} units
 * @param {(command: string, vars?: object) => Promise<{ code: number, output: string }>} run
 */
export async function runUnit(name, dir, units, run) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  const { code, output } = await run(units.command, { CI_CD_UNIT: name, CI_CD_UNIT_DIR: dir });
  return { code, output, seconds: Math.round((Date.now() - started) / 100) / 10 };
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
