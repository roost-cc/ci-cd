// The run log: one record of each version 2 gate run, one JSON object a line
// (JSON Lines), in <run_log>/<project name>.jsonl, and the totals that
// `bin/ci stats` prints from it. The schema of a record is
// schema/ci-cd-run.schema.json. README "The run log" describes both.
import { appendFile, mkdir, open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { withFileLock } from './file-lock.mjs';
import { safeAssetStem } from './file-name.mjs';
import { fail } from './runner-error.mjs';
import { RUN_SCHEMA, validateRunRecord } from './schemas.mjs';
import { isInstant, tenths } from './time.mjs';

const LOG_EXTENSION = '.jsonl';

/**
 * The run record of the gate result `result` (gate.json) of the project `repo`.
 * A stage that .ci-cd.json declares with units counts its units, also when
 * it did not start and gate.json has no units for it; any other stage has
 * null for both counts.
 * @param {object} result
 * @param {string} repo the project.name of .ci-cd.json
 * @param {string[]} [withUnits] the names of the stages that declare units
 */
export function runRecord(result, repo, withUnits = []) {
  return {
    schema: RUN_SCHEMA,
    finished: result.finished,
    repo,
    entry_point: result.entry_point,
    mode: result.mode,
    commit: result.commit,
    tree: result.cache.tree,
    environment: result.cache.environment,
    verdict: result.verdict,
    cache: { status: result.cache.status, reason: result.cache.reason },
    stages: result.stages.map(({ name, status, cache, seconds, saved_seconds, units }) => ({
      name,
      status,
      cache,
      seconds,
      saved_seconds,
      units_ran: withUnits.includes(name) ? unitCount(units, 'ran') : null,
      units_reused: withUnits.includes(name) ? unitCount(units, 'reused') : null,
    })),
  };
}

/**
 * How many of a stage's `units` (gate.json) have the cache status `cache`;
 * 0 when the stage did not start (null `units`).
 * @param {{ cache: string }[] | null} units
 * @param {'ran' | 'reused'} cache
 */
function unitCount(units, cache) {
  return (units ?? []).filter((unit) => unit.cache === cache).length;
}

/**
 * Appends `record` as one line to <dir>/<repo>.jsonl. Every run on the machine
 * appends to the same file, and a long record takes several writes, so the
 * append holds the kernel lock on the file <dir>/<repo>.jsonl.lock: no other
 * append comes between the writes of one record. An append that failed part way can leave a last
 * line with no newline; the next append then starts with a newline, so that
 * only the partial line is lost, not the next record too. A failure goes to
 * `onFailure(path, error)`, and nothing is thrown.
 * @param {string} dir the run log's directory
 * @param {{ repo: string }} record
 * @param {(path: string, error: Error) => void} onFailure
 */
export async function appendRecord(dir, record, onFailure) {
  const path = join(dir, `${safeAssetStem(record.repo)}${LOG_EXTENSION}`);
  try {
    await mkdir(dir, { recursive: true });
    await withFileLock(`${path}.lock`, async () => {
      const start = (await endsLine(path)) ? '' : '\n';
      await appendFile(path, `${start}${JSON.stringify(record)}\n`);
    });
  } catch (error) {
    onFailure(path, error);
  }
}

/**
 * Whether the file at `path` is missing, empty or ends in a newline.
 * @param {string} path
 */
async function endsLine(path) {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return true;
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

/**
 * The records of every .jsonl file in the run log `dir`, and the number of
 * lines skipped: a line that is not JSON, or not a record by its schema, or
 * whose `finished` is no real time. An
 * empty line is no record and is not counted. A missing directory has none.
 * Any other directory or file that cannot be read fails with a message that
 * names its path.
 * @param {string} dir
 * @returns {Promise<{ records: object[], skipped: number }>}
 */
export async function readRunLog(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { records: [], skipped: 0 };
    fail(`stats: cannot read the run log ${dir}: ${error.message}`);
  }
  const records = [];
  let skipped = 0;
  for (const name of names.filter((file) => file.endsWith(LOG_EXTENSION)).sort()) {
    const path = join(dir, name);
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      fail(`stats: cannot read the run log ${path}: ${error.message}`);
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        skipped++;
        continue;
      }
      if ((await validateRunRecord(record)).length > 0 || !isInstant(record.finished)) skipped++;
      else records.push(record);
    }
  }
  return { records, skipped };
}

/**
 * The totals of `records` for each repo and entry point, sorted by both: the
 * runs, the stages that ran (a stage with seconds) and their seconds, the
 * stages reused, the seconds that reuse saved, and the units that ran and that
 * were reused. With `since`, only the runs that finished at or after it count.
 * @param {object[]} records
 * @param {{ since?: Date }} [options]
 */
export function totals(records, { since } = {}) {
  const rows = new Map();
  for (const record of records) {
    if (since && new Date(record.finished) < since) continue;
    const id = JSON.stringify([record.repo, record.entry_point]);
    if (!rows.has(id)) {
      rows.set(id, {
        repo: record.repo,
        entry_point: record.entry_point,
        runs: 0,
        stages_ran: 0,
        seconds_ran: 0,
        stages_reused: 0,
        seconds_saved: 0,
        units_ran: 0,
        units_reused: 0,
      });
    }
    const row = rows.get(id);
    row.runs++;
    for (const stage of record.stages) {
      if (stage.seconds !== null) {
        row.stages_ran++;
        row.seconds_ran += stage.seconds;
      }
      if (stage.cache === 'reused') row.stages_reused++;
      // A stage with units saves the seconds of its reused units also when
      // some of its units ran, so its cache is then `ran`.
      if (stage.saved_seconds !== null) row.seconds_saved += stage.saved_seconds;
      // A record from before units has neither field.
      row.units_ran += stage.units_ran ?? 0;
      row.units_reused += stage.units_reused ?? 0;
    }
  }
  return [...rows.values()]
    .map((row) => ({ ...row, seconds_ran: tenths(row.seconds_ran), seconds_saved: tenths(row.seconds_saved) }))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.entry_point.localeCompare(b.entry_point));
}

const COLUMNS = [
  ['repo', 'repo'],
  ['entry point', 'entry_point'],
  ['runs', 'runs'],
  ['stages ran', 'stages_ran'],
  ['seconds ran', 'seconds_ran'],
  ['stages reused', 'stages_reused'],
  ['seconds saved', 'seconds_saved'],
  ['units ran', 'units_ran'],
  ['units reused', 'units_reused'],
];

// A cell of the text table on one line: each control character, such as a
// line break in a repo name or an entry point, as a \u escape.
function cellText(value) {
  return String(value).replace(
    /[\u0000-\u001f\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * The rows of `totals` as a text table with a header line, one line for each
 * row; no line at all when there is no row. Text columns are aligned left and
 * numbers right. A control character in a cell is printed as a \u escape, so
 * each row stays one line; `--json` keeps the values as they are.
 * @param {object[]} rows
 */
export function formatTotals(rows) {
  if (rows.length === 0) return [];
  const cells = [COLUMNS.map(([title]) => title), ...rows.map((row) => COLUMNS.map(([, key]) => cellText(row[key])))];
  // A loop, not Math.max(...): a run log may have more rows than a call takes arguments.
  const widths = COLUMNS.map(() => 0);
  for (const line of cells) {
    for (const [column, cell] of line.entries()) widths[column] = Math.max(widths[column], cell.length);
  }
  return cells.map((line) =>
    line
      .map((cell, column) => (column < 2 ? cell.padEnd(widths[column]) : cell.padStart(widths[column])))
      .join('  ')
      .trimEnd(),
  );
}
