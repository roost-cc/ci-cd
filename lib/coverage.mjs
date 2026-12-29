// The built-in coverage stage of the version 2 gate (README "Contract v2"): it
// runs diff-cover twice on the test stages' coverage reports, once against the
// base for the changed lines and once against git's empty tree for the total,
// and compares each figure with its limit.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CHILD_OUTPUT_LIMIT } from './child-output.mjs';
import { withoutHookGitVars } from './git.mjs';
import { fail } from './runner-error.mjs';

const DIFF_COVER_INSTALL_HINT = 'uv tool install diff-cover';
// Git's empty tree: a diff against it holds every line of the commit.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Runs the coverage stage and returns its figures and whether it passed.
 * Throws when diff-cover is missing or fails, when `reports` is empty, and when
 * the total, or one report on its own, counts no line: a check that measured
 * nothing fails. The reports that share `stage` and `item`, the units' reports
 * of a stage with units, count as one there.
 * @param {object} input
 * @param {string} input.baseDir the directory of .ci-cd.json, where diff-cover runs
 * @param {{ stage: string, item: number | null, path: string }[]} input.reports the coverage reports this run
 *   collected; `item` numbers a report of a list (lib/stages.mjs reportFiles), null for a single path and for
 *   a unit's report
 * @param {{ changed_lines: number, floor: number, exclude: string[] }} input.settings `stages.coverage`
 * @param {string} input.base the commit the changed lines are taken from
 * @param {string} input.outDir where diff-cover writes its JSON reports
 * @param {(tool: string, cwd: string) => Promise<boolean>} input.hasTool
 * @param {() => Promise<void>} input.whenRunning awaited before each diff-cover run; never resolves after a signal
 * @returns {Promise<{ changed_lines: number, threshold: number, total: number, floor: number, pass: boolean }>}
 */
export async function runCoverage({ baseDir, reports, settings, base, outDir, hasTool, whenRunning }) {
  if (!(await hasTool('diff-cover', baseDir))) {
    fail(`coverage: diff-cover is not on PATH. Install it: ${DIFF_COVER_INSTALL_HINT}.`);
  }
  if (reports.length === 0) fail('coverage: no test stage collected a coverage report in this run');
  await mkdir(outDir, { recursive: true });
  const options = [
    ...(settings.exclude.length > 0 ? ['--exclude', ...settings.exclude] : []),
    '--ignore-staged',
    '--ignore-unstaged',
  ];
  const diffCover = async (name, compare, from = reports) => {
    const json = join(outDir, `${name}.json`);
    const args = [...from.map((report) => report.path), ...options, ...compare, '--format', `json:${json}`];
    // spawnSync holds back a signal's handler until diff-cover ends: no run starts after it.
    await whenRunning();
    const result = spawnSync('diff-cover', args, {
      cwd: baseDir,
      env: withoutHookGitVars(),
      encoding: 'utf8',
      maxBuffer: CHILD_OUTPUT_LIMIT,
    });
    if (result.status !== 0) {
      // Node's own error (a missing tool, too much output) names the cause.
      const output = result.error?.message || `${result.stderr || ''}${result.stdout || ''}`.trim() || '(no output)';
      fail(`coverage: diff-cover failed (${result.status ?? 'signal'}):\n${output}`);
    }
    return linesCounted(json, await readFile(json, 'utf8'));
  };
  const everyLine = [`--compare-branch=${EMPTY_TREE}`, '--diff-range-notation=..'];
  const changed = await diffCover('changed', [`--compare-branch=${base}`]);
  const total = await diffCover('total', everyLine);
  if (total.lines === 0) fail(`coverage: the total counts no line: ${NO_LINE_HINT}`);
  // Each report counts a line of its own, so a report that names no file of
  // the repo does not hide behind the others; each gets its own total file.
  // The reports of the units of one stage count together: one unit, such as
  // one test file, may cover no counted line.
  const groups = Map.groupBy(reports, (report) => `${report.stage}${report.item ? `-${report.item}` : ''}`);
  for (const [name, group] of groups) {
    const own = await diffCover(`total-${name}`, everyLine, group);
    if (own.lines === 0) {
      const [{ stage, item }] = group;
      const which = group.length > 1 ? `s of its units count` : `${item ? ` ${item}` : ''} counts`;
      fail(`coverage: the ${stage} stage's coverage report${which} no line: ${NO_LINE_HINT}`);
    }
  }
  const changedFigure = percentCovered(changed);
  const totalFigure = percentCovered(total);
  return {
    changed_lines: changedFigure,
    threshold: settings.changed_lines,
    total: totalFigure,
    floor: settings.floor,
    pass: changedFigure >= settings.changed_lines && totalFigure >= settings.floor,
  };
}

const NO_LINE_HINT =
  'its paths name no file of the repo that diff-cover counts (they are read from the directory of .ci-cd.json)';

// The lines counted and the lines not covered, from a diff-cover JSON report.
function linesCounted(path, raw) {
  let report;
  try {
    report = JSON.parse(raw);
  } catch (error) {
    fail(`coverage: could not parse ${path}: ${error.message}`);
  }
  const lines = report?.total_num_lines;
  const violations = report?.total_num_violations;
  if (!Number.isInteger(lines) || !Number.isInteger(violations)) {
    fail(`coverage: ${path} has no total_num_lines and total_num_violations`);
  }
  return { lines, violations };
}

// Lines covered over lines counted, times 100; 100 when no line counts (a
// change with no counted line). Not diff-cover's own figure, which it rounds.
function percentCovered({ lines, violations }) {
  // Multiplied first: (7 / 100) * 100 is 7.000000000000001 in floating point.
  return lines === 0 ? 100 : ((lines - violations) * 100) / lines;
}

// A figure as the stage prints it: cut, not rounded, to two decimals, so a
// figure under its limit never prints as the limit. It cuts the shortest
// decimal that reads back as the figure: `figure * 100` in floating point puts
// 70.1 a little under 7010, which would print as 70.09.
export function formatPercent(figure) {
  // Under 1e-6, String() writes an exponent; the cut of such a figure is 0.
  const [whole, decimals = ''] = (figure < 1e-6 ? '0' : String(figure)).split('.');
  return `${Number(`${whole}.${decimals.slice(0, 2)}`)}%`;
}
