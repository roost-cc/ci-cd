// The version 2 gate: the stages of `.ci-cd.json` `stages`, run in the full or
// the fast mode, the test stages' reports, their retry and quarantine, and the
// gate result gate.json (schema/ci-cd-gate.schema.json). README "Contract v2"
// describes both modes.
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

import { formatPercent, runCoverage } from './coverage.mjs';
import { baseCommit, git } from './git.mjs';
import { readJunit, readQuarantine } from './junit.mjs';
import { fail, reportError } from './runner-error.mjs';
import { STAGES, TEST_STAGES } from './schemas.mjs';

// The fast check runs these, and stops at the first failure (D4 item 1).
const FAST_STAGES = ['setup', 'lint', 'typecheck', 'unit'];

export const GATE_MODES = ['full', 'fast'];
// The gate result's file name in the reports directory. The queue reads it too.
export const GATE_RESULT = 'gate.json';
// The fast check's wall time budget (D4 item 2): over it, the check still passes.
const FAST_BUDGET_SECONDS = 60;

/**
 * @typedef {object} StageRunner The runner's own steps, which the stages use.
 * @property {(config: object, name: string, options: object, baseDir: string, outcome?: { complete?: boolean }) => Promise<number>} runAction
 *   runs `config.actions[name]` and returns its exit code; `outcome.complete`
 *   says whether every step ran.
 * @property {(artifacts: object[], actionDir: string, artifactsDir: string) => Promise<string[]>} copyArtifacts
 *   copies files to a directory; throws for a missing file that is not optional.
 * @property {(run: object, baseDir: string, failOn: string) => Promise<number>} gateVulns
 *   runs the vulns scan, with its ci-cd-vulns/v1 report in `run.vulns`.
 * @property {(tool: string, cwd: string) => Promise<boolean>} hasTool
 *   says whether `tool` is on PATH.
 * @property {() => Promise<void>} whenRunning
 *   resolves after one turn of the event loop, or never after a signal ended the run.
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
  // This run's gate.json replaces the earlier one; a run that ends before it leaves none.
  await dropGateResult(place);
  const reportsDir = gateReportsDir(place);
  // A file or a symlink there would fail publishReports after every stage ran.
  const found = await lstat(reportsDir).catch(() => null);
  if (found && !found.isDirectory()) fail(`the gate's reports directory ${reportsDir} is not a directory`);
  // Read once per run; an invalid list fails the run before any stage (E70 R8).
  const quarantine = await readQuarantine(baseDir, config.quarantine);
  // The run writes its reports in a directory of its own, beside the reports
  // directory, and moves it into place at the end (publishReports). So two runs
  // of the commit in separate checkouts (two `ci check` runs) collect only their
  // own reports. Two runs in one checkout share the paths that the stage
  // commands write, and one can collect a report of the other. The exit handler
  // removes the directory of a run that ends before that. A SIGKILL leaves it,
  // and so does a signal to a gate with no record: there the signal ends the
  // process, and no exit handler runs.
  await mkdir(dirname(reportsDir), { recursive: true });
  // mkdir, not mkdtemp: the directory gets the mode that the umask gives, as the
  // published reports directory must; mkdtemp would make it 0700.
  const runDir = `${reportsDir}.run-${randomBytes(3).toString('hex')}`;
  await mkdir(runDir);
  process.once('exit', () => rmSync(runDir, { recursive: true, force: true }));
  const commit = place.why ? null : place.commit;
  const names = mode === 'fast' ? FAST_STAGES : STAGES;
  console.log(`ci-cd: gate (${mode}): ${names.join(', ')}`);

  const stages = [];
  const context = {
    config,
    options,
    baseDir,
    run,
    runner,
    reportsDir: runDir,
    commit,
    mode,
    quarantine,
    flakes: [],
    quarantined: [],
    coverage: null,
  };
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
    // After a signal, no stage starts, also after a synchronous step such as the
    // git calls of unchangedLockfiles (a step's commands and a rerun wait in runShell).
    await runner.whenRunning();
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
    flakes: context.flakes,
    quarantined: context.quarantined,
    coverage: context.coverage,
    vulns: run.vulns ?? null,
  };
  // An interrupted run writes no gate.json, also after a last stage that ran synchronously.
  await runner.whenRunning();
  await writeFile(join(runDir, GATE_RESULT), `${JSON.stringify(result, null, 2)}\n`);
  await publishReports(runDir, reportsDir);
  const resultPath = join(reportsDir, GATE_RESULT);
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
// (recordPlace), beside the check records; undefined when there is neither.
function reportsDirOf(place) {
  if (process.env.CI_ARTIFACTS_DIR) return artifactsReportsDir(process.env.CI_ARTIFACTS_DIR);
  return place.reportsDir;
}

/**
 * The gate's reports directory, which holds gate.json, under a run's
 * CI_ARTIFACTS_DIR. The queue reads each repo's gate.json there.
 * @param {string} artifactsDir
 */
export function artifactsReportsDir(artifactsDir) {
  return resolve(artifactsDir, 'gate');
}

function gateReportsDir(place) {
  const dir = reportsDirOf(place);
  if (!dir) fail(`the gate's reports need a git checkout or CI_ARTIFACTS_DIR: ${place.why}`);
  return dir;
}

/**
 * The steps `body(run)` of a `ci gate` or `ci check` run, as a function of
 * `run`. A version 2 run that starts its stages removes the gate.json of an
 * earlier run (runStages). A run that throws before that removes it too, so it
 * leaves no gate.json to be read as its own, unless it had found that it runs
 * no stage and set `run.noStages`: a version 1 file, or a `check-record` push.
 * @param {object} place recordPlace
 * @param {(run: object) => Promise<number>} body
 * @returns {(run: object) => Promise<number>}
 */
export function droppingGateResult(place, body) {
  return async (run) => {
    try {
      return await body(run);
    } catch (error) {
      if (!run.noStages) await dropGateResult(place);
      throw error;
    }
  };
}

// Removes the gate result of an earlier run from the reports directory of
// `place` (recordPlace).
async function dropGateResult(place) {
  const dir = reportsDirOf(place);
  if (!dir) return;
  // ENOTDIR: a file holds a directory's name, so there is no gate.json.
  await rm(join(dir, GATE_RESULT), { force: true }).catch((error) => {
    if (error.code !== 'ENOTDIR') throw error;
  });
}

// Moves the run's directory `runDir` to `reportsDir`, so `reportsDir` holds one
// whole run, never a mix of two. A directory already there, an earlier or a
// concurrent run's, is first renamed out of the way and then removed, so
// `reportsDir` is absent for a moment between the two renames.
async function publishReports(runDir, reportsDir) {
  const replaced = `${runDir}.replaced`;
  try {
    for (;;) {
      try {
        return await rename(runDir, reportsDir);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      }
      await rm(replaced, { recursive: true, force: true });
      await rename(reportsDir, replaced).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  } finally {
    await rm(replaced, { recursive: true, force: true });
  }
}

// The base of the change to `at` (baseCommit): the remote's old tip on a push,
// else the merge base. Throws when there is none.
function changeBase(baseDir, at) {
  const fromRef = process.env.PRE_COMMIT_REMOTE_BRANCH ? process.env.PRE_COMMIT_FROM_REF : undefined;
  return baseCommit(baseDir, { fromRef, commit: at });
}

// The fast check's reason to skip `setup`: no file of `lockfiles` changed
// between the base (changeBase) and the commit. Null when one changed, when a
// path of `lockfiles` names no file of the commit (a wrong directory, a typo),
// or when there is no base to compare with: then `setup` runs. The paths are
// taken from the directory of .ci-cd.json, as git takes them from `baseDir`.
function unchangedLockfiles(spec, baseDir, commit) {
  const at = commit ?? 'HEAD';
  const unknown = spec.lockfiles.filter((path) => !git(baseDir, ['ls-tree', '--name-only', at, '--', path]).stdout);
  if (unknown.length > 0) {
    console.log(`ci-cd: stage setup runs: no file of ${at.slice(0, 12)} matches the lockfiles ${unknown.join(', ')}`);
    return null;
  }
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
  const { config, options, baseDir, run, runner } = context;
  try {
    if (name === 'coverage') return await coverageStage(spec, context);
    if (name === 'vulns') {
      stage.exit_code = await runner.gateVulns(run, baseDir, spec.fail_on);
      return stage.exit_code === 0;
    }
    if (TEST_STAGES.has(name)) return await testStage(name, spec, stage, context);
    stage.exit_code = await runner.runAction({ ...config, actions: { [name]: spec } }, name, options, baseDir);
    return stage.exit_code === 0;
  } catch (error) {
    reportError(error);
    return false;
  }
}

// A test stage (README "Retry and quarantine"). It passes when its commands
// exit 0, or when every testcase that failed is quarantined. Otherwise the
// full mode runs it once more, and the rerun decides; the fast mode never
// reruns, as a hook never retries (E70 C4).
async function testStage(name, spec, stage, context) {
  const firstRun = await runTests(name, spec, stage, context);
  if (firstRun.passed) return true;
  const first = await collectedTestcases(name, spec, context);
  recordQuarantined(name, first, context);
  if (onlyQuarantinedFailed(name, firstRun, first, context)) return true;
  if (context.mode === 'fast') return false;
  // Each first-run JUnit report stays beside the rerun's, as junit.first.xml
  // or junit-<n>.first.xml. If a rename fails, the reports renamed before it
  // get their names back: the stage fails with no rerun and all its reports
  // under the first run's names. Each one is tried; a report that cannot get
  // its name back keeps <name>.first.xml, the log names it, and the stage
  // reports the rename's error.
  const collectedDir = join(context.reportsDir, name);
  const renamed = [];
  try {
    for (const report of junitReports(spec)) {
      const firstReport = join(collectedDir, report.name);
      if (!existsSync(firstReport)) continue;
      const kept = join(collectedDir, report.name.replace(/\.xml$/, '.first.xml'));
      await rename(firstReport, kept);
      renamed.push([firstReport, kept]);
    }
  } catch (error) {
    for (const [firstReport, kept] of renamed.reverse()) {
      await rename(kept, firstReport).catch((restoreError) => {
        console.error(`ci-cd: stage ${name}: ${name}/${basename(kept)} keeps its name: ${restoreError.message}`);
      });
    }
    throw error;
  }
  stage.reran = true;
  console.log(`ci-cd: stage ${name}: failed; running it once more`);
  const rerunRun = await runTests(name, spec, stage, context);
  const rerun = await collectedTestcases(name, spec, context);
  recordQuarantined(name, rerun, context);
  recordFlakes(name, first, rerun, context);
  return rerunRun.passed || onlyQuarantinedFailed(name, rerunRun, rerun, context);
}

// Runs a test stage's commands once and collects its reports. Returns
// `passed`, whether the commands passed, and `whole`, whether every command ran
// and both reports were collected. A failed run keeps the reports it wrote; a
// passed one must have both (E70 R8).
async function runTests(name, spec, stage, { config, options, baseDir, runner, reportsDir }) {
  const stageDir = workingDirectory(baseDir, spec);
  const collectedDir = join(reportsDir, name);
  const reports = reportFiles(spec.reports);
  // A report from an earlier run must not stand in for one this run did not write.
  for (const report of reports) {
    await rm(resolve(stageDir, report.path), { force: true });
    await rm(join(collectedDir, report.name), { force: true });
  }
  const outcome = {};
  stage.exit_code = await runner.runAction({ ...config, actions: { [name]: spec } }, name, options, baseDir, outcome);
  const passed = stage.exit_code === 0;
  const collected = reports.map((report) => ({ ...report, optional: !passed }));
  const copied = await runner.copyArtifacts(collected, stageDir, collectedDir);
  return { passed, whole: outcome.complete === true && copied.length === reports.length };
}

// The directory an action's or a stage's commands run in.
export function workingDirectory(baseDir, spec) {
  return resolve(baseDir, spec.working_directory || '.');
}

// The testcases of the JUnit reports the stage's last run left, joined; null
// when one is missing or cannot be read (a run killed while it wrote it): the
// other reports cannot tell a missing report's results.
async function collectedTestcases(name, spec, { reportsDir, baseDir }) {
  const paths = junitReports(spec).map((report) => join(reportsDir, name, report.name));
  if (!paths.every((path) => existsSync(path))) return null;
  const testcases = [];
  for (const path of paths) {
    try {
      testcases.push(...(await readJunit(path, { root: baseDir, dir: workingDirectory(baseDir, spec) })));
    } catch (error) {
      console.error(`ci-cd: stage ${name}: ${error.message}`);
      return null;
    }
  }
  return testcases;
}

// Whether a failed run (runTests) passes by the quarantine rule: it is whole,
// and its failed testcases are all quarantined. A run with a command that did
// not run, a missing report, or no failed testcase (a crash, a timeout, a
// report that cannot be read) is a failure.
function onlyQuarantinedFailed(name, run, testcases, { quarantine }) {
  if (!run.whole) {
    console.error(
      `ci-cd: stage ${name}: a command did not run, or a report is missing: the quarantine rule does not apply`,
    );
    return false;
  }
  const failed = [...idsWith(testcases, 'failed')];
  if (failed.length === 0) {
    console.error(`ci-cd: stage ${name}: its commands failed, and its JUnit report names no failed test`);
    return false;
  }
  const counted = failed.filter((id) => !quarantine.has(id));
  if (counted.length > 0) {
    console.error(`ci-cd: stage ${name}: failed tests: ${counted.join(', ')}`);
    return false;
  }
  return true;
}

// Each quarantined test that failed in a run goes in gate.json `quarantined`
// with its bug, once per stage, whatever the stage's verdict.
function recordQuarantined(name, testcases, { quarantine, quarantined }) {
  for (const id of idsWith(testcases, 'failed')) {
    if (!quarantine.has(id) || quarantined.some((entry) => entry.stage === name && entry.id === id)) continue;
    quarantined.push({ stage: name, id, bug: quarantine.get(id) });
    console.log(`ci-cd: stage ${name}: quarantined test failed, ignored: ${id} (${quarantine.get(id)})`);
  }
}

// Each test that failed in the first run and passed in the rerun is a flake,
// for gate.json `flakes`. Two testcases can share an ID: while one of them
// still fails in the rerun, the ID is no flake. A quarantined test is not one
// either: its bug is already open.
function recordFlakes(name, first, rerun, { quarantine, flakes }) {
  const passed = idsWith(rerun, 'passed');
  const failedAgain = idsWith(rerun, 'failed');
  for (const id of idsWith(first, 'failed')) {
    if (!passed.has(id) || failedAgain.has(id) || quarantine.has(id)) continue;
    flakes.push({ stage: name, id });
    console.log(`ci-cd: stage ${name}: flaky test, failed and then passed: ${id}`);
  }
}

// The IDs of the testcases (collectedTestcases) with `status`, each once; none
// for a run that left no report.
function idsWith(testcases, status) {
  return new Set((testcases ?? []).filter((test) => test.status === status).map((test) => test.id));
}

// The coverage stage (lib/coverage.mjs) on the coverage reports the test stages
// collected in this run; its figures go in `context.coverage`, for gate.json.
async function coverageStage(spec, context) {
  const { config, baseDir, runner, reportsDir, commit } = context;
  const collected = [...TEST_STAGES]
    .filter((stage) => !config.stages[stage].skip)
    .flatMap((stage) =>
      reportFiles(config.stages[stage].reports)
        .filter((report) => report.kind === 'coverage')
        .map((report) => ({ stage, item: report.item, path: join(reportsDir, stage, report.name) })),
    );
  const reports = collected.filter((report) => existsSync(report.path));
  const base = changeBase(baseDir, commit ?? 'HEAD');
  const { pass, ...figures } = await runCoverage({
    baseDir,
    reports,
    settings: spec,
    base: base.commit,
    outDir: join(reportsDir, 'coverage'),
    hasTool: runner.hasTool,
    whenRunning: runner.whenRunning,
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

// A test stage's reports, as copyArtifacts takes them: `kind` junit or
// coverage, `path` where the commands write it, and `name`, its collected
// name. `reports.junit` and `reports.coverage` each hold a path or a list of
// paths. A path is collected as junit.xml, and coverage.lcov or coverage.xml
// (Cobertura); item `item` (from 1) of a list as junit-<item>.xml, and
// coverage-<item>.lcov or coverage-<item>.xml. `item` is null for a path.
function reportFiles({ junit, coverage }) {
  const named = (kind, paths) =>
    (typeof paths === 'string' ? [paths] : paths).map((path, index) => {
      const item = typeof paths === 'string' ? null : index + 1;
      const extension = kind === 'junit' || extname(path) === '.xml' ? '.xml' : '.lcov';
      return { kind, path, item, name: `${kind}${item ? `-${item}` : ''}${extension}` };
    });
  return [...named('junit', junit), ...named('coverage', coverage)];
}

// The JUnit reports of the test stage `spec` (reportFiles).
function junitReports(spec) {
  return reportFiles(spec.reports).filter((report) => report.kind === 'junit');
}
