// The version 2 gate: the stages of `.ci-cd.json` `stages`, run in the full or
// the fast mode, the test stages' reports, and the gate result gate.json
// (schema/ci-cd-gate.schema.json). README "Contract v2" describes both modes.
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

import { formatPercent, runCoverage } from './coverage.mjs';
import { baseCommit, git } from './git.mjs';
import { fail, reportError } from './runner-error.mjs';

// The eight stages, in the order they run.
const STAGES = ['setup', 'lint', 'typecheck', 'unit', 'integration', 'e2e', 'coverage', 'vulns'];
// The fast check runs these, and stops at the first failure (D4 item 1).
const FAST_STAGES = ['setup', 'lint', 'typecheck', 'unit'];
const TEST_STAGES = new Set(['unit', 'integration', 'e2e']);

export const GATE_MODES = ['full', 'fast'];
// The fast check's wall time budget (D4 item 2): over it, the check still passes.
export const FAST_BUDGET_SECONDS = 60;

/**
 * @typedef {object} StageRunner The runner's own steps, which the stages use.
 * @property {(config: object, name: string, options: object, baseDir: string) => Promise<number>} runAction
 *   runs `config.actions[name]` and returns its exit code.
 * @property {(artifacts: object[], actionDir: string, artifactsDir: string) => Promise<string[]>} copyArtifacts
 *   copies files to a directory; throws for a missing file that is not optional.
 * @property {(run: object, baseDir: string, failOn: string) => Promise<number>} gateVulns
 *   runs the vulns scan, with its ci-cd-vulns/v1 report in `run.vulns`.
 * @property {(tool: string, cwd: string) => Promise<boolean>} hasTool
 *   says whether `tool` is on PATH.
 */

/**
 * Runs the stages of the version 2 `config` in `mode`, writes gate.json in the
 * reports directory, and returns the exit code: 1 when a stage failed, else 0.
 * Each stage that starts goes in `run.steps`, for the check record.
 * @param {object} config the declared .ci-cd.json
 * @param {object} options the command's options: `mode` and `budgetSeconds` from the command line
 * @param {string} baseDir
 * @param {{ place: object, run: object, mode?: string }} context `place` from recordPlace;
 *   `mode`, when the command sets it, else the one `.ci-cd.json` and the push choose
 * @param {StageRunner} runner
 */
export async function runStages(config, options, baseDir, { place, run, mode: commandMode }, runner) {
  const mode = commandMode ?? options.mode ?? defaultMode(config);
  const started = Date.now();
  const reportsDir = gateReportsDir(place);
  await rm(reportsDir, { recursive: true, force: true });
  await mkdir(reportsDir, { recursive: true });
  const commit = place.why ? null : place.commit;
  const names = mode === 'fast' ? FAST_STAGES : STAGES;
  console.log(`ci-cd: gate (${mode}): ${names.join(', ')}`);

  const stages = [];
  const context = { config, options, baseDir, run, runner, reportsDir, commit, coverage: null };
  for (const name of names) {
    const stage = { name, status: 'not_run', reason: null, seconds: null, exit_code: null, reran: false };
    stages.push(stage);
    const stopped = mode === 'fast' && stages.some((earlier) => earlier.status === 'fail');
    if (stopped) {
      console.log(`ci-cd: stage ${name}: not run (an earlier stage failed)`);
      continue;
    }
    const spec = config.stages[name];
    const skip = spec.skip ?? (mode === 'fast' && name === 'setup' ? unchangedLockfiles(spec, baseDir, commit) : null);
    if (skip) {
      stage.status = 'skip';
      stage.reason = skip;
      console.log(`ci-cd: stage ${name}: skip: ${skip}`);
      continue;
    }
    run.steps.push(name);
    const stageStarted = Date.now();
    console.log(`ci-cd: stage ${name}`);
    stage.status = (await runStage(name, spec, stage, context)) ? 'pass' : 'fail';
    stage.seconds = Math.round((Date.now() - stageStarted) / 100) / 10;
    console.log(`ci-cd: stage ${name}: ${stage.status} (${stage.seconds} s)`);
  }

  const seconds = (Date.now() - started) / 1000;
  const budget = options.budgetSeconds ?? FAST_BUDGET_SECONDS;
  const overBudget = mode === 'fast' ? seconds > budget : null;
  if (overBudget) {
    console.log(`ci-cd: fast check took ${seconds.toFixed(1)} s, over the ${budget} s budget (D4)`);
  }
  const failed = stages.filter((stage) => stage.status === 'fail').map((stage) => `'${stage.name}'`);
  const result = {
    schema: 'ci-cd-gate/v1',
    mode,
    commit,
    started: new Date(started).toISOString(),
    finished: new Date().toISOString(),
    verdict: failed.length > 0 ? 'fail' : 'pass',
    over_budget: overBudget,
    stages,
    flakes: [],
    quarantined: [],
    coverage: context.coverage,
    vulns: run.vulns ?? null,
  };
  const resultPath = join(reportsDir, 'gate.json');
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  if (failed.length > 0) console.error(`ci-cd: gate failed on ${failed.join(', ')}`);
  else console.log('ci-cd: gate passed');
  console.log(`ci-cd: gate result: ${resultPath}`);
  return failed.length > 0 ? 1 : 0;
}

// Without --mode, a push to a repo that the queue lands runs the fast check;
// anything else runs the full gate.
function defaultMode(config) {
  return process.env.PRE_COMMIT_REMOTE_BRANCH && config.promotion === 'queue' ? 'fast' : 'full';
}

// $CI_ARTIFACTS_DIR/gate when it is set, else <git-common-dir>/ci-cd/gate/<commit>/
// (recordPlace), beside the check records.
function gateReportsDir(place) {
  if (process.env.CI_ARTIFACTS_DIR) return resolve(process.env.CI_ARTIFACTS_DIR, 'gate');
  if (place.why) fail(`the gate's reports need a git checkout or CI_ARTIFACTS_DIR: ${place.why}`);
  return place.reportsDir;
}

// The base of the change to `at` (baseCommit): the remote's old tip on a push,
// else the merge base. Throws when there is none.
function changeBase(baseDir, at) {
  const fromRef = process.env.PRE_COMMIT_REMOTE_BRANCH ? process.env.PRE_COMMIT_FROM_REF : undefined;
  return baseCommit(baseDir, { fromRef, commit: at });
}

// The fast check's reason to skip `setup`: no file of `lockfiles` changed
// between the base (changeBase) and the commit. Null when one changed, or when
// there is no base to compare with: then `setup` runs.
function unchangedLockfiles(spec, baseDir, commit) {
  const at = commit ?? 'HEAD';
  let base;
  try {
    base = changeBase(baseDir, at);
  } catch (error) {
    console.log(`ci-cd: stage setup runs: no base to compare the lockfiles with (${error.message})`);
    return null;
  }
  const diff = git(baseDir, ['diff', '--quiet', base.commit, at, '--', ...spec.lockfiles]);
  if (diff.status === 1) return null;
  if (!diff.ok) {
    console.log(`ci-cd: stage setup runs: git cannot compare the lockfiles (${diff.stderr})`);
    return null;
  }
  return `no lockfile changed since ${base.commit.slice(0, 12)}`;
}

// Runs one stage; returns whether it passed. An error that a stage throws
// fails that stage only.
async function runStage(name, spec, stage, context) {
  const { config, options, baseDir, run, runner, reportsDir } = context;
  try {
    if (name === 'coverage') return await coverageStage(spec, context);
    if (name === 'vulns') {
      stage.exit_code = await runner.gateVulns(run, baseDir, spec.fail_on);
      return stage.exit_code === 0;
    }
    const stageDir = resolve(baseDir, spec.working_directory || '.');
    const reports = TEST_STAGES.has(name) ? reportFiles(spec.reports) : [];
    // A report from an earlier run must not stand in for one this run did not write.
    for (const report of reports) await rm(resolve(stageDir, report.path), { force: true });
    stage.exit_code = await runner.runAction({ ...config, actions: { [name]: spec } }, name, options, baseDir);
    const passed = stage.exit_code === 0;
    // A failed stage keeps the reports it wrote; a passed one must have both (E70 R8).
    const collected = reports.map((report) => ({ ...report, optional: !passed }));
    if (collected.length > 0) await runner.copyArtifacts(collected, stageDir, join(reportsDir, name));
    return passed;
  } catch (error) {
    reportError(error);
    return false;
  }
}

// The coverage stage (lib/coverage.mjs) on the coverage reports the test stages
// collected in this run; its figures go in `context.coverage`, for gate.json.
async function coverageStage(spec, context) {
  const { baseDir, runner, reportsDir, commit } = context;
  const collected = [...TEST_STAGES].flatMap((name) =>
    ['coverage.lcov', 'coverage.xml'].map((file) => join(reportsDir, name, file)),
  );
  const reports = collected.filter((path) => existsSync(path));
  const base = changeBase(baseDir, commit ?? 'HEAD');
  const { pass, ...figures } = await runCoverage({
    baseDir,
    reports,
    settings: spec,
    base: base.commit,
    outDir: join(reportsDir, 'coverage'),
    hasTool: runner.hasTool,
  });
  context.coverage = figures;
  console.log(
    `ci-cd: coverage: changed lines ${formatPercent(figures.changed_lines)} (threshold ${figures.threshold}%), ` +
      `total ${formatPercent(figures.total)} (floor ${figures.floor}%)`,
  );
  if (figures.changed_lines < figures.threshold) console.error('ci-cd: coverage: changed lines under the threshold');
  if (figures.total < figures.floor) console.error('ci-cd: coverage: total under the floor');
  return pass;
}

// A test stage's reports, as copyArtifacts takes them: the JUnit report as
// junit.xml, the coverage report as coverage.xml (Cobertura) or coverage.lcov.
function reportFiles({ junit, coverage }) {
  return [
    { path: junit, name: 'junit.xml' },
    { path: coverage, name: extname(coverage) === '.xml' ? 'coverage.xml' : 'coverage.lcov' },
  ];
}
