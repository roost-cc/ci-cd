// The version 2 gate: the stages of `.ci-cd.json` `stages`, run in the full or
// the fast mode, the test stages' reports, their retry and quarantine, and the
// gate result gate.json (schema/ci-cd-gate.schema.json), the reuse of a
// stage's stored pass from the result cache, and the run's record in the run
// log. README "Contract v2" describes both modes, the cache and the run log.
import { randomBytes } from 'node:crypto';
import { constants, existsSync, rmSync } from 'node:fs';
import { copyFile, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

import { STORED_STAGES, cacheKey, checkoutTree, isClean, openCache, unitId, unitKey } from './cache.mjs';
import { formatPercent, runCoverage } from './coverage.mjs';
import { baseCommit, git } from './git.mjs';
import { readJunit, readQuarantine } from './junit.mjs';
import { appendRecord, runRecord } from './run-log.mjs';
import { fail, reportError } from './runner-error.mjs';
import { STAGES, TEST_STAGES } from './schemas.mjs';
import { runId, scopeName } from './scope.mjs';
import { secondsSince, tenths } from './time.mjs';
import {
  inPool,
  listUnits,
  printUnit,
  freshDirectory,
  readUnitInputs,
  realDirectories,
  removeCacheDirectory,
  runUnit,
  unitDirectory,
  unitFiles,
  unitReportFiles,
} from './units.mjs';
import { DEPLOYMENT_CONFIG_ENV, loadDeploymentConfig } from './vulns-fix.mjs';

// The fast check runs these, and stops at the first failure.
const FAST_STAGES = ['setup', 'lint', 'typecheck', 'unit'];

export const GATE_MODES = ['full', 'fast'];
// The gate result's file name in the reports directory. The queue reads it too.
export const GATE_RESULT = 'gate.json';
// The fast check's wall time budget: over it, the check still passes.
const FAST_BUDGET_SECONDS = 60;

/**
 * @typedef {object} StageRunner The runner's own steps, which the stages use.
 * @property {(config: object, name: string, options: object, baseDir: string, outcome?: { complete?: boolean }) => Promise<number>} runAction
 *   runs `config.actions[name]` and returns its exit code; `outcome.complete`
 *   says whether every step ran.
 * @property {(name: string, spec: object, commands: string[], options: object, baseDir: string) => Promise<(command: string, vars?: object, options?: { scope?: string }) => Promise<{ code: number, stdout: string, output: string, scope: string | null }>>} stageCommands
 *   checks the tools of the stage's shell `commands` once, and returns a function
 *   that runs one of them in the stage's directory and environment, with `vars`
 *   added, and holds its output back. With `scope`, the command runs in the
 *   user scope of that name, and `scope` of the result is the scope's number
 *   (lib/scope.mjs); without it, `scope` of the result is null.
 * @property {(baseDir: string) => Promise<import('./recorder.mjs').Recorder | { problem: string }>} openRecorder
 *   starts the recorder of opened files for the checkout at `baseDir`
 *   (README "The recorder"), or says why the run has no record.
 * @property {(run: string) => Promise<void>} stopScopes
 *   stops every user scope of the run `run`, and what their commands left running.
 * @property {(stop: () => Promise<void>) => void} atSignal
 *   takes a function that a signal that ends the run awaits after it has stopped the steps.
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
 * @param {{ place: object, run: object, checkout: { tree: string | null, clean: boolean }, mode?: string }} context
 *   `place` from recordPlace; `checkout` from sampleCheckout, before the command read
 *   .ci-cd.json; `mode`, when the command sets it, else the one `.ci-cd.json` and the push choose
 * @param {StageRunner} runner
 */
export async function runStages(config, options, baseDir, { place, run, checkout, mode: commandMode }, runner) {
  // A forced run runs every stage: the full mode, which runs each stage after
  // a failure and never skips setup for unchanged lockfiles.
  const mode = options.force ? 'full' : (commandMode ?? options.mode ?? defaultMode(config));
  const started = Date.now();
  // This run's gate.json replaces the earlier one; a run that ends before it leaves none.
  await dropGateResult(place);
  const reportsDir = gateReportsDir(place);
  // A file or a symlink there would fail publishReports after every stage ran.
  const found = await lstat(reportsDir).catch(() => null);
  if (found && !found.isDirectory()) fail(`the gate's reports directory ${reportsDir} is not a directory`);
  // Read once per run; an invalid list fails the run before any stage.
  const quarantine = await readQuarantine(baseDir, config.quarantine);
  // Before the run's directory exists: CI_ARTIFACTS_DIR may lie in the checkout.
  const runCache = await openRunCache(baseDir, options, mode, checkout);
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
    // The directory of each unit of a test stage with units that listed its
    // units in this run, by stage, for the coverage stage.
    unitDirs: new Map(),
    runCache,
    recording: runRecording(runner, baseDir),
    // The stored passes that a forced run's failures contradict, for gate.json.
    contradicted: [],
    // A stage after a failed setup ran on a checkout that setup did not
    // prepare: its pass is not the pass of the tree, so it is not stored.
    setupFailed: () => stages.some((earlier) => earlier.name === 'setup' && earlier.status === 'fail'),
  };
  // The fast mode stops at the first failure.
  const stopped = (name) => {
    if (mode !== 'fast' || !stages.some((earlier) => earlier.status === 'fail')) return false;
    console.log(`ci-cd: stage ${name}: not run (an earlier stage failed)`);
    return true;
  };
  // With the cache, setup waits here until the first stored stage, or unit, that must run.
  let waitingSetup = null;
  // Runs the setup that waits, before the stored stage `name` runs a command.
  // Returns false when the fast mode stops at that setup's failure.
  const setupFirst = async (name) => {
    if (waitingSetup) {
      await startStage('setup', config.stages.setup, waitingSetup, context);
      waitingSetup = null;
      if (stopped(name)) return false;
    }
    // A stage that starts on a checkout that setup or an earlier stage
    // changed is not stored, also when the checkout is clean again at its end.
    if (runCache.cache) checkoutUnchanged(baseDir, runCache);
    return true;
  };
  // The stages with units that failed before setup could run: in `list` or in a tool check.
  const failedFirst = [];
  for (const name of names) {
    const stage = {
      name,
      status: 'not_run',
      reason: null,
      seconds: null,
      exit_code: null,
      reran: false,
      cache: null,
      saved_seconds: null,
      from: null,
      units: null,
    };
    stages.push(stage);
    if (stopped(name)) continue;
    const spec = config.stages[name];
    // A test stage with units is not stored as a whole: each unit's pass is (unitStage).
    const stored = STORED_STAGES.has(name) && !spec.units;
    const skip = spec.skip ?? (mode === 'fast' && name === 'setup' ? unchangedLockfiles(spec, baseDir, commit) : null);
    if (skip) {
      stage.status = 'skip';
      stage.reason = skip;
      console.log(`ci-cd: stage ${name}: skip: ${skip}`);
      continue;
    }
    // A forced run reuses no stage, so its setup runs in its place.
    if (name === 'setup' && runCache.cache && !options.force) {
      waitingSetup = stage;
      continue;
    }
    let looked = null;
    if (STORED_STAGES.has(name)) {
      // A forced run reads no entry.
      if (stored && runCache.cache && !options.force && (await reuseStage(name, stage, runCache, context))) continue;
      if (spec.units) {
        // A stage with units runs `list` and looks its units up first; setup
        // runs only when a unit must run.
        looked = await lookUpUnits(name, spec, stage, context);
        if (looked.error) failedFirst.push(name);
        if (looked.pending.length > 0 && !(await setupFirst(name))) {
          // The fast mode stopped at that setup: the stage did not start, and lists no unit.
          stage.units = null;
          continue;
        }
      } else if (!(await setupFirst(name))) continue;
    }
    await startStage(name, spec, stage, context, looked);
    if (!runCache.cache || !stored) continue;
    // A stage's failure in a forced run removes a stored pass also after a
    // failed setup: a wrong pass that stays lets the tree through every gate,
    // and a right one that goes costs one run.
    if (stage.status === 'pass') {
      if (context.setupFailed()) console.log(`ci-cd: stage ${name}: not stored: setup failed in this run`);
      else await storeStage(name, stage, runCache, context);
    } else if (options.force) {
      await dropContradicted(
        { stage: name, unit: null },
        [{ key: cacheKey({ ...runCache.parts, stage: name }) }],
        context,
      );
    }
  }
  if (waitingSetup) {
    waitingSetup.status = 'skip';
    waitingSetup.reason =
      failedFirst.length > 0
        ? `no stored stage had to run: ${failedFirst.join(', ')} failed before its first unit, ` +
          'and each other one was reused or skipped'
        : 'no stored stage had to run: each one was reused or skipped';
    console.log(`ci-cd: stage setup: skip: ${waitingSetup.reason}`);
  }
  context.recording.close();
  if (runCache.stored) await runCache.cache.removeOld();

  const seconds = (Date.now() - started) / 1000;
  const budget = options.budgetSeconds ?? FAST_BUDGET_SECONDS;
  const overBudget = mode === 'fast' ? seconds > budget : null;
  if (overBudget) {
    console.log(`ci-cd: fast check took ${seconds.toFixed(1)} s, over the ${budget} s budget`);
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
    cache: runCache.record,
    entry_point: entryPoint(),
    contradicted: context.contradicted,
  };
  // An interrupted run writes no gate.json and no run record, also after a
  // last stage that ran synchronously.
  await runner.whenRunning();
  await writeFile(join(runDir, GATE_RESULT), `${JSON.stringify(result, null, 2)}\n`);
  await publishReports(runDir, reportsDir);
  const resultPath = join(reportsDir, GATE_RESULT);
  // The run log holds the runs that published their gate.json: the record is
  // appended after it, and not after a signal or a failed publication.
  if (runCache.runLog) {
    await runner.whenRunning();
    const status = runCache.record.status;
    const withUnits = names.filter((name) => config.stages[name].units);
    await appendRecord(runCache.runLog, runRecord(result, config.project.name, withUnits), runCache.failed);
    // A failed append shows in gate.json's `cache`.
    if (runCache.record.status !== status) await replaceFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  }
  if (failed.length > 0) console.error(`ci-cd: gate failed on ${failed.join(', ')}`);
  else console.log('ci-cd: gate passed');
  console.log(`ci-cd: gate result: ${resultPath}`);
  return failed.length > 0 ? 1 : 0;
}

// Writes `text` to `path` under another name and renames it into place, so a
// reader sees the old file or the new one, never a part.
async function replaceFile(path, text) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Without --mode, a push to a repo that the queue lands runs the fast check;
// anything else runs the full gate.
function defaultMode(config) {
  return process.env.PRE_COMMIT_REMOTE_BRANCH && config.promotion === 'queue' ? 'fast' : 'full';
}

/**
 * What started the run, for gate.json: CI_CD_ENTRY_POINT when it is set, else
 * `hook` when pre-commit started it (pre-commit sets PRE_COMMIT, to any value),
 * else `command`. An empty CI_CD_ENTRY_POINT names no entry point: the command
 * refuses it before any stage (parseArgs).
 */
export function entryPoint() {
  return process.env.CI_CD_ENTRY_POINT ?? (process.env.PRE_COMMIT !== undefined ? 'hook' : 'command');
}

/**
 * The checkout at `dir` before the run reads anything from it: the tree of
 * HEAD, and whether it is clean (lib/cache.mjs). The run uses the cache only
 * when the checkout is still the same after it read .ci-cd.json, the
 * quarantine list and the deployment config. With no deployment config named,
 * no cache can be on, and the sample runs no git: a push that the promotion
 * gate decides from a check record waits only for that record's lookup.
 * @param {string} dir
 */
export function sampleCheckout(dir) {
  if (!process.env[DEPLOYMENT_CONFIG_ENV]) return { tree: null, clean: false };
  return { tree: checkoutTree(dir), clean: isClean(dir) };
}

/**
 * The run's use of the result cache (README "The result cache"). `record` is
 * gate.json's `cache`. `cache` is the open cache (lib/cache.mjs), or null when
 * the run neither reads nor writes it: no deployment config, or a checkout
 * that is not clean. `stored` becomes true when the run stores an entry.
 * `runLog` is the run log's directory, or null with no deployment config.
 * `failed(path, error)` takes each failure of the cache or the run log: the
 * first one prints one warning and sets the status `failed`. A failed read
 * counts as no entry, so the stage runs.
 * @param {string} baseDir
 * @param {object} options the command's options, with `target` and `platform`
 * @param {string} mode
 * @param {{ tree: string | null, clean: boolean }} checkout sampleCheckout, before the run read its inputs
 */
async function openRunCache(baseDir, options, mode, checkout) {
  const deployment = await loadDeploymentConfig();
  const record = {
    status: 'off',
    reason: null,
    tree: null,
    environment: hostname(),
  };
  const failed = (path, error) => {
    if (record.status === 'failed') return;
    record.status = 'failed';
    record.reason = `${path}: ${error.message}`;
    console.error(`ci-cd: warning: the result cache failed, and the gate goes on without it: ${record.reason}`);
  };
  // The run log is kept whenever a cache is configured, also when this run does not use the cache.
  const runLog = deployment?.cache.runLog ?? null;
  const off = (reason) => {
    record.reason = reason;
    console.log(`ci-cd: cache: off: ${reason}`);
    return { record, cache: null, runLog, failed };
  };
  if (!deployment) return off(`no cache is configured (${DEPLOYMENT_CONFIG_ENV} is not set); every stage runs`);
  const { tree } = checkout;
  if (!tree) return off('the checkout has no commit; every stage runs');
  if (!checkout.clean) {
    return off('the checkout has an uncommitted change or an untracked file; every stage runs and none is stored');
  }
  // The run read its inputs after the sample: they are those of the tree only
  // when the checkout is still clean and at that tree.
  if (!checkoutUnchanged(baseDir, { tree })) {
    return off('the checkout changed while the run read its config; every stage runs and none is stored');
  }
  record.status = 'on';
  record.tree = tree;
  const forced = options.force ? ' (forced: every stored stage runs, and no stored pass is read)' : '';
  console.log(`ci-cd: cache: on, for the tree ${tree.slice(0, 12)}${forced}`);
  const cache = openCache(deployment.cache, failed);
  return {
    record,
    cache,
    runLog,
    failed,
    tree,
    commit: git(baseDir, ['rev-parse', 'HEAD']).stdout,
    parts: {
      tree,
      mode,
      target: options.target || null,
      platform: options.platform || null,
    },
    stored: false,
    // Set when the run finds the checkout changed (checkoutUnchanged).
    changed: false,
  };
}

// Reuses the stored pass of the stage `name`, when the cache holds one: its
// reports go where a run of the stage puts them, its flakes and quarantined
// tests go in `context`, and `stage` says where the pass came from. Returns
// whether it did; a restore that fails counts as no entry. A pass is reused
// only while the checkout is clean and at the tree of the key: a stage or
// setup that changed the checkout ends the reuse for the rest of the run.
async function reuseStage(name, stage, runCache, context) {
  if (!unchangedFor(name, 'not reused', context.baseDir, runCache)) return false;
  const key = cacheKey({ ...runCache.parts, stage: name });
  const entry = await runCache.cache.lookup(key, passReports(context.config.stages[name]));
  if (!entry) return false;
  if (!(await runCache.cache.restore(entry, join(context.reportsDir, name), unchangedNow(context.baseDir, runCache)))) {
    // The checkout may have changed while the restore waited for the cache's lock.
    unchangedFor(name, 'not reused', context.baseDir, runCache);
    return false;
  }
  takePass(`stage ${name}`, entry, stage, context);
  stage.from = {
    environment: entry.environment,
    commit: entry.commit,
    finished: entry.finished,
  };
  return true;
}

// Takes the stored pass `entry` of a stage or of a unit, which `label` names,
// into `record`, its record in gate.json, and its flakes and quarantined tests
// into `into`; prints with `print` the line that says so.
function takePass(label, entry, record, into, print = console.log) {
  keepTests(entry, into);
  record.status = 'pass';
  record.cache = 'reused';
  record.saved_seconds = entry.result.seconds;
  print(
    `ci-cd: ${label}: reused: it passed in ${entry.result.seconds} s on ${entry.environment} ` +
      `at ${entry.commit.slice(0, 12)} (${entry.finished})`,
  );
}

// In a forced run, the failure of a stage, or of one unit of a stage with
// units, contradicts a pass that the cache holds for it on this tree. `failed`
// is `{ stage, unit }`, with `unit` null for a whole stage; `keys` are the
// keys of its passes on this tree, in the order of a lookup, each
// `{ key, identity }` (lib/cache.mjs Identity; none for a whole stage). A unit
// may hold a pass under several of them. The pass under each key is removed, so the
// next run of the tree runs the stage or the unit again, and `contradicted`
// lists each removed pass for gate.json. One line for each pass names what
// failed and the run that stored the pass, and says whether the pass is
// removed. The line and `contradicted` name the pass that the removal took,
// which another run may have stored after this run started. A failure on a
// checkout that changed during the run is not a failure of the keys' tree, so
// it removes nothing.
async function dropContradicted(failed, keys, { runCache, contradicted, baseDir }) {
  const label = failed.unit === null ? `stage ${failed.stage}` : `unit ${failed.unit} of stage ${failed.stage}`;
  const against = (entry) =>
    `ci-cd: ${label}: failed against a stored pass from ${entry.environment} at ${entry.finished}`;
  // At each removal, under the cache's lock, the checkout is still clean and
  // at the tree of the keys; once it is not, every pass that is left is kept.
  for (const { key, identity } of keys) {
    const removed = await runCache.cache.remove(key, identity, unchangedNow(baseDir, runCache));
    if (!removed && runCache.changed) {
      const entry = await runCache.cache.lookup(key, null, identity);
      if (entry) console.error(`${against(entry)}; the stored pass is kept: the checkout changed during the run`);
      continue;
    }
    if (removed === false) {
      const entry = await runCache.cache.lookup(key, null, identity);
      if (entry) console.error(`${against(entry)}; the stored pass could not be removed`);
      continue;
    }
    if (!removed) continue;
    contradicted.push({
      ...failed,
      key,
      environment: removed.environment,
      finished: removed.finished,
    });
    console.error(`${against(removed)}; the stored pass is removed`);
  }
}

// Whether the checkout is still clean and at the tree of the run's keys: a
// run reads the cache, writes to it or removes from it only then. Once the
// checkout changed, it counts as changed for the rest of the run.
function checkoutUnchanged(baseDir, runCache) {
  if (!runCache.changed) runCache.changed = !(isClean(baseDir) && checkoutTree(baseDir) === runCache.tree);
  return !runCache.changed;
}

// checkoutUnchanged as the `allowed` of a change to the cache (lib/cache.mjs),
// which calls it at the change, with the cache's lock held.
function unchangedNow(baseDir, runCache) {
  return () => checkoutUnchanged(baseDir, runCache);
}

// Stores the pass of the stage `name`, with the reports that it collected,
// when the checkout is still clean and at the tree of the key.
async function storeStage(name, stage, runCache, context) {
  const { baseDir, reportsDir, flakes, quarantined } = context;
  if (!unchangedFor(name, 'not stored', baseDir, runCache)) return;
  const key = await runCache.cache.store(
    {
      ...runCache.parts,
      stage: name,
      commit: runCache.commit,
      result: {
        seconds: stage.seconds,
        exit_code: stage.exit_code,
        reran: stage.reran,
      },
      flakes: flakes.filter((flake) => flake.stage === name),
      quarantined: quarantined.filter((test) => test.stage === name),
    },
    TEST_STAGES.has(name) ? join(reportsDir, name) : null,
    passReports(context.config.stages[name]),
    undefined,
    unchangedNow(baseDir, runCache),
  );
  if (key) runCache.stored = true;
  // The checkout may have changed while the store waited for the cache's lock.
  else unchangedFor(name, 'not stored', baseDir, runCache);
}

// Runs the stage `name` and records its status and seconds in `stage`. For a
// stage with units, `looked` is its lookUpUnits, whose time counts in the
// stage's seconds. A stage with units whose every unit was reused has no
// seconds, as a reused stage.
async function startStage(name, spec, stage, context, looked = null) {
  const { run, runner } = context;
  // After a signal, no stage starts, also after a synchronous step such as the
  // git calls of unchangedLockfiles (a step's commands and a rerun wait in runShell).
  await runner.whenRunning();
  run.steps.push(name);
  const stageStarted = Date.now() - (looked?.ms ?? 0);
  console.log(`ci-cd: stage ${name}`);
  if (STORED_STAGES.has(name)) stage.cache = 'ran';
  const passed = await runStage(name, spec, stage, context, looked);
  stage.status = passed ? 'pass' : 'fail';
  if (stage.cache === 'reused') {
    console.log(`ci-cd: stage ${name}: ${stage.status}: every unit was reused`);
    return;
  }
  stage.seconds = secondsSince(stageStarted);
  console.log(`ci-cd: stage ${name}: ${stage.status} (${stage.seconds} s)`);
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
// `reportsDir` is absent for a moment between the two renames. Each directory
// is renamed to a new name, and a directory that cannot be removed is left
// with a warning: a file that an earlier run left never stops this run's
// result.
async function publishReports(runDir, reportsDir) {
  const replaced = [];
  try {
    for (;;) {
      try {
        return await rename(runDir, reportsDir);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      }
      const aside = `${runDir}.replaced-${replaced.length + 1}`;
      try {
        await rename(reportsDir, aside);
        replaced.push(aside);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  } finally {
    for (const dir of replaced) {
      await rm(dir, { recursive: true, force: true }).catch((error) => {
        console.error(`ci-cd: warning: could not remove the replaced reports ${dir}: ${error.message}`);
      });
    }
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
async function runStage(name, spec, stage, context, looked) {
  const { config, options, baseDir, run, runner } = context;
  try {
    if (name === 'coverage') return await coverageStage(spec, context);
    if (name === 'vulns') {
      stage.exit_code = await runner.gateVulns(run, baseDir, spec.fail_on);
      return stage.exit_code === 0;
    }
    if (TEST_STAGES.has(name) && spec.units) return await unitStage(name, spec, stage, context, looked);
    if (TEST_STAGES.has(name)) return await testStage(name, spec, stage, context);
    stage.exit_code = await runner.runAction({ ...config, actions: { [name]: spec } }, name, options, baseDir);
    return stage.exit_code === 0;
  } catch (error) {
    reportError(error);
    return false;
  }
}

// A test stage (README "Retry and quarantine"), decided by runVerdict on the
// stage's JUnit reports. A stage that gets a rerun keeps each first-run JUnit
// report beside the rerun's, as junit.first.xml or junit-<n>.first.xml.
async function testStage(name, spec, stage, context) {
  const label = `stage ${name}`;
  const collectedDir = join(context.reportsDir, name);
  const paths = junitReports(spec).map((report) => join(collectedDir, report.name));
  const runOnce = async () => runVerdict(name, label, spec, await runTests(name, spec, stage, context), paths, context);
  const first = await runOnce();
  if (!first.rerun) return first.passed;
  await keepFirstRun(
    label,
    paths.map((path) => [path, join(collectedDir, firstRunName(basename(path)))]),
    context.reportsDir,
  );
  stage.reran = true;
  return (await rerunDecides(name, label, spec, first, paths, runOnce, context)).passed;
}

// The verdict of one run of a test stage (runTests) or of one unit, by the
// rules of README "Retry and quarantine". `run` has `passed`, whether its
// commands exited 0, `whole`, whether every command ran and every report is
// there, and `missing`, the reports that are not there. Returns `passed`,
// `rerun`, whether the full mode runs it once more, and after a failure the
// testcases of its JUnit reports at `paths`. A run passes when its commands
// exit 0 and leave every report, or when every testcase that failed is
// quarantined. A run whose commands exit 0 and leave a report missing fails
// with no rerun. The fast mode never reruns, as a hook never retries.
async function runVerdict(name, label, spec, run, paths, context) {
  if (run.passed && run.whole) return { passed: true, rerun: false, testcases: null };
  if (run.passed) {
    console.error(`ci-cd: ${label}: its commands passed, and a report is missing: ${run.missing.join(', ')}`);
    return { passed: false, rerun: false, testcases: null };
  }
  const testcases = await collectedTestcases(label, spec, paths, context);
  recordQuarantined(name, label, testcases, context);
  const passed = onlyQuarantinedFailed(label, run, testcases, context);
  return { passed, rerun: !passed && context.mode !== 'fast', testcases };
}

// Renames each [from, to] of `pairs` whose `from` exists, so that the first
// run of a test stage or of a unit stays beside its rerun. If a rename fails,
// the ones before it get their names back, and the error goes on: the stage
// fails with no rerun. Each one is tried; one that cannot get its name back
// keeps `to`, and the log names it, relative to `reportsDir`.
async function keepFirstRun(label, pairs, reportsDir) {
  const renamed = [];
  try {
    for (const [from, to] of pairs) {
      if (!existsSync(from)) continue;
      await rename(from, to);
      renamed.push([from, to]);
    }
  } catch (error) {
    for (const [from, to] of renamed.reverse()) {
      await rename(to, from).catch((restoreError) => {
        console.error(`ci-cd: ${label}: ${relative(reportsDir, to)} keeps its name: ${restoreError.message}`);
      });
    }
    throw error;
  }
}

// The rerun of a test stage or of a unit whose first run `first` (runVerdict)
// failed: `again` runs it once more and returns its runVerdict, which decides.
// Each test that failed in the first run and passed in the rerun is a flake.
// The rerun's JUnit reports are at `paths`, or at the rerun's own `paths`.
async function rerunDecides(name, label, spec, first, paths, again, context) {
  console.log(`ci-cd: ${label}: failed; running it once more`);
  const rerun = await again();
  let testcases = rerun.testcases;
  // runVerdict reads no report of a run that passed.
  if (rerun.passed && !testcases) {
    testcases = await collectedTestcases(label, spec, rerun.paths ?? paths, context);
    recordQuarantined(name, label, testcases, context);
  }
  recordFlakes(name, label, first.testcases, testcases, context);
  return rerun;
}

// The first part of a test stage with units (README "Units"), before setup:
// checks the tools of `units.list` and `units.command` and runs `list`; with
// the cache, looks up each unit (README "Units in the cache"). `stage.units`
// gets each unit's record for gate.json. Throws nothing: it returns `error`,
// which fails the stage in unitStage, and `pending`, the indexes of the units
// that must run, none after an error. It also returns what unitStage needs:
// `run`, `names`, `dirs`, `own`, `cached`, the `lines` that unitStage prints
// under the stage's line, and `ms`, the time that it took.
async function lookUpUnits(name, spec, stage, context) {
  const { options, baseDir, runner, reportsDir } = context;
  const { units } = spec;
  const started = Date.now();
  const looked = { pending: [], lines: [], error: null, ms: 0 };
  const print = (line) => looked.lines.push(line);
  stage.units = [];
  try {
    const run = await runner.stageCommands(name, spec, [units.list, units.command], options, baseDir);
    const names = await listUnits(units, run);
    const dirs = names.map((unit) => unitDirectory(reportsDir, name, unit));
    // A unit's `cache` stays null until its command runs (runOnce) or its pass
    // is reused, so a unit that never started is not counted as one that ran.
    stage.units = names.map((unit) => ({
      name: unit,
      status: 'fail',
      cache: null,
      seconds: 0,
      saved_seconds: null,
      reran: false,
    }));
    // Each unit's own flakes and quarantined tests, for its stored pass. Those
    // of a reused unit go in gate.json when the stage starts (unitStage).
    const own = names.map(() => ({ flakes: [], quarantined: [] }));
    looked.own = own;
    const cached = unitCache(name, spec, context);
    // Before each unit's lookup, the checkout is still clean and at the tree
    // of the keys; once it is not, no unit is reused from then on.
    let lookUp = Boolean(cached?.lookUp);
    let reused = 0;
    for (const index of names.keys()) {
      lookUp &&= unchangedFor(name, `no ${reused > 0 ? 'more ' : ''}unit is reused`, baseDir, context.runCache, print);
      if (lookUp && (await reuseUnit(stage.units[index], dirs[index], spec, cached, own[index], context, print))) {
        reused += 1;
      } else {
        looked.pending.push(index);
      }
    }
    Object.assign(looked, { run, names, dirs, own, cached });
  } catch (error) {
    looked.error = error;
    looked.pending = [];
  }
  looked.ms = Date.now() - started;
  return looked;
}

// The run's record of opened files (README "The recorder"), for the stages
// that set `units.inputs.recorder`. `open()` starts the recorder once, for the
// first stage that asks, and resolves to it, or to null when the run has no
// record; `problem()` then says why the run has no record.
// While the run has a recorder, `scope()` names a new unit scope of the run,
// and `stopScopes()` stops each one that started, as a signal that ends the
// run does. `close()` ends the recorder.
function runRecording(runner, baseDir) {
  const id = runId();
  let opening = null;
  let recorder = null;
  let missing = null;
  let scopes = 0;
  const open = async () => {
    // A failure to start the recorder costs only the record, never the verdict.
    const opened = await runner.openRecorder(baseDir).catch((error) => ({ problem: error.message }));
    if (typeof opened.problem === 'string') {
      missing = opened.problem;
      return null;
    }
    recorder = opened;
    runner.atSignal(() => runner.stopScopes(id));
    return recorder;
  };
  return {
    open: () => (opening ??= open()),
    problem: () => missing,
    scope: () => scopeName(id, (scopes += 1)),
    stopScopes: () => runner.stopScopes(id),
    close: () => recorder?.close(),
  };
}

// A test stage with units (README "Units"), after lookUpUnits `looked`: each
// pending unit runs `units.command` on its own, `units.concurrency` at a time.
// A unit is decided by runVerdict, as a test stage, on its own reports. A unit
// that gets a rerun runs once more, alone, after the other units have ended,
// and keeps its first run's directory as <dir>.first. The stage passes when
// every unit passed or was reused. With the cache, each pass is stored after
// the last unit (README "The result cache").
async function unitStage(name, spec, stage, context, looked) {
  const { runner, reportsDir } = context;
  const { units } = spec;
  for (const line of looked.lines) console.log(line);
  for (const tests of looked.own ?? []) keepTests(tests, context);
  if (looked.error) throw looked.error;
  const { run, names, dirs, own, cached, pending } = looked;
  context.unitDirs.set(name, dirs);
  // A unit's flakes and quarantined tests go in gate.json as they happen, and in its own lists.
  const unitContext = (index) => ({ ...context, own: own[index] });
  // A stage that stores its units' passes and sets `recorder` asks for the
  // record of opened files before its first unit runs. While the run has a
  // recorder, each run of a unit's command runs in a scope of its own, and
  // `numbers` keeps the scope number of each unit's last run. A unit whose
  // scope gave no number (null) has no valid inputs, and its rerun has no scope.
  const recorded = Boolean(units.inputs.recorder && cached && pending.length > 0);
  const recorder = recorded ? await context.recording.open() : null;
  const numbers = new Map();
  // Runs the unit `index` once, prints its line, and returns its runVerdict,
  // its exit code and the `paths` of its JUnit reports. A report counts only
  // as a file of its own inside the unit's directory (unitReportFiles); the
  // verdict reads only such JUnit reports.
  const runOnce = async (index) => {
    await runner.whenRunning();
    const record = stage.units[index];
    const scope = recorder && numbers.get(index) !== null ? context.recording.scope() : undefined;
    const result = await runUnit(record.name, dirs[index], units, run, reportsDir, scope);
    if (recorder) numbers.set(index, result.scope);
    record.cache = 'ran';
    record.seconds = tenths(record.seconds + result.seconds);
    const { files, missing } = await unitReportFiles(dirs[index], unitReportPaths(spec), reportsDir);
    const unitRun = {
      passed: result.code === 0,
      whole: missing.length === 0,
      missing,
    };
    const paths = junitReports(spec).flatMap((report) => (files.has(report.path) ? [files.get(report.path)] : []));
    const verdict = await runVerdict(name, `unit ${record.name}`, spec, unitRun, paths, unitContext(index));
    record.status = verdict.passed ? 'pass' : 'fail';
    printUnit(record.name, verdict.passed, result);
    return { ...verdict, code: result.code, paths };
  };
  // The verdict of each unit that has its last run: a unit that waits for its
  // rerun, and a unit that never started, have none.
  const outcomes = new Map();
  // An error that stops the stage stops no unit's accounting: the units that
  // have their verdict are stored, or contradict their passes, and the stage's
  // totals count them; then the error fails the stage.
  let stopped = null;
  try {
    const firsts = new Map();
    await inPool(pending, units.concurrency, async (index) => {
      const first = await runOnce(index);
      if (first.rerun) firsts.set(index, first);
      else outcomes.set(index, first);
    });
    for (const index of pending.filter((waiting) => firsts.has(waiting))) {
      const first = firsts.get(index);
      const record = stage.units[index];
      const label = `unit ${record.name}`;
      await keepFirstRun(label, [[dirs[index], `${dirs[index]}.first`]], reportsDir);
      record.reran = true;
      stage.reran = true;
      outcomes.set(index, await rerunDecides(name, label, spec, first, null, () => runOnce(index), unitContext(index)));
    }
  } catch (error) {
    stopped = { error };
  }
  // The record holds each open of the units once settle() has resolved; then
  // the stage stops what its units left running in their scopes. `opens` is
  // the stage's record: the recorder, the scope numbers and the problem.
  let opens = null;
  if (recorded) {
    opens = { recorder, numbers, problem: recorder ? await recorder.settle() : context.recording.problem() };
    if (recorder) await context.recording.stopScopes();
  }
  let passed;
  try {
    passed = await accountUnits(name, spec, stage, { ...looked, opens }, outcomes, context);
  } catch (error) {
    // The error that stopped the stage is the one that fails it.
    if (!stopped) throw error;
    reportError(error);
  }
  if (stopped) throw stopped.error;
  return passed;
}

// The end of unitStage, for the units of `outcomes` that have their verdict:
// stores each pass, and in a forced run removes the passes that a failure
// contradicts; sets the stage's `cache`, `saved_seconds` and `exit_code`
// (null when no unit failed and an error stopped the stage first), and
// returns whether every unit with a verdict passed. `opens` is the stage's
// record of opened files (unitStage), or null.
async function accountUnits(name, spec, stage, { names, dirs, own, cached, pending, opens }, outcomes, context) {
  const decided = pending.filter((index) => outcomes.has(index));
  const passed = decided.filter((index) => outcomes.get(index).passed);
  const stored = cached
    ? await storeUnits(name, spec, passed, { dirs, outcomes, own, stage, cached, opens }, context)
    : 0;
  if (opens?.problem) await noRecord(name, stage, opens, stored, { cached, pending }, context);
  // In a forced run, a unit that failed contradicts its stored pass on this
  // tree. Not after a failed setup: every unit may then fail for that reason
  // alone, and the run would remove every unit's pass and name every unit,
  // where the report is there to name the unit whose inputs miss a file.
  if (cached && context.options.force && !context.setupFailed()) {
    for (const index of decided) {
      if (outcomes.get(index).passed) continue;
      const unit = stage.units[index].name;
      await dropContradicted({ stage: name, unit }, await unitKeys(unit, spec, cached, context.runCache), context);
    }
  }
  const reused = stage.units.filter((record) => record.cache === 'reused');
  stage.cache = reused.length === names.length ? 'reused' : 'ran';
  stage.saved_seconds =
    reused.length > 0 ? tenths(reused.reduce((sum, record) => sum + record.saved_seconds, 0)) : null;
  const failed = decided.map((index) => outcomes.get(index)).find((outcome) => !outcome.passed);
  // A stage whose every unit was reused ran no unit, so it has no exit code, as a reused stage.
  // Nor has a stage that an error stopped before each unit that had to run had its verdict,
  // unless a unit failed: no command gave the exit code 0 of the whole stage.
  const complete = decided.length === pending.length;
  stage.exit_code = stage.cache === 'reused' ? null : failed ? failed.code : complete ? 0 : null;
  return !failed;
}

// The keys of the units of the stage `name` in this run (README "The result
// cache"), or null when the run uses no cache or git cannot read the tree:
// `files` (unitFiles), `lookUp`, whether the run reads stored passes (a forced
// run does not), and the unit's `id`, its `treeKey` and the `listKey` of a
// list of its inputs, `{ name, files }` (the cache's lists).
function unitCache(name, spec, { config, options, baseDir, runCache }) {
  if (!runCache.cache) return null;
  // The files that are inputs of every unit, whatever the stage declares: the
  // config, and the quarantine list and lockfiles at the paths that the run
  // reads them from. The pathspecs and the relative inputs are taken from the
  // directory of the config, which can differ from the working directory.
  const configPath = resolve(baseDir, options.config);
  const fixed = [configPath, config.quarantine, ...(config.stages.setup.lockfiles ?? [])].map((path) =>
    resolve(baseDir, path),
  );
  let files;
  try {
    files = unitFiles(dirname(configPath), runCache.tree, spec.units, fixed);
  } catch (error) {
    runCache.failed(baseDir, error);
    return null;
  }
  const { mode, target, platform } = runCache.parts;
  return {
    files,
    lookUp: !options.force,
    id: (unit) =>
      unitId({
        project: config.project.name,
        stage: name,
        unit,
        mode,
        target,
        platform,
      }),
    treeKey: (id) => unitKey(id, { tree: runCache.tree }),
    listKey: (id, list) =>
      unitKey(id, {
        list: list.name,
        common: files.common,
        files: list.files.map((path) => [path, files.hashOf(path)]),
      }),
    // The fields of a pass of the unit under the key of `list`, or of the tree for null (lib/cache.mjs Identity).
    identity: (unit, list) => ({
      stage: name,
      unit,
      mode,
      target,
      platform,
      ...(list ? {} : { tree: runCache.tree }),
    }),
  };
}

// Whether the checkout is still clean and at the tree of the run's keys
// (checkoutUnchanged); when not, prints with `print` that the stage `name` `what`.
function unchangedFor(name, what, baseDir, runCache, print = console.log) {
  if (checkoutUnchanged(baseDir, runCache)) return true;
  print(`ci-cd: stage ${name}: ${what}: the checkout changed during the run`);
  return false;
}

// The keys of the unit `unit` on this tree, in the order of a lookup: the key
// of each list of the unit's inputs, the most recently used first, and then
// the key of the tree; a unit of `whole_tree` has only the key of the tree.
// Each is `{ key, list, identity }`, with the list's files, or null for the
// tree, and the fields of a pass under the key (lib/cache.mjs Identity).
async function unitKeys(unit, spec, cached, runCache) {
  const id = cached.id(unit);
  const lists = spec.units.whole_tree.includes(unit) ? [] : await runCache.cache.lists(id);
  const candidates = [
    ...lists.map((list) => ({
      key: cached.listKey(id, list),
      list: list.files,
    })),
    { key: cached.treeKey(id), list: null },
  ];
  return candidates.map((candidate) => ({
    ...candidate,
    identity: cached.identity(unit, candidate.list),
  }));
}

// Reuses the stored pass of the unit of `record`, when the cache holds one
// under one of its keys (unitKeys). The pass's reports go into the unit's
// directory `dir`, its flakes and quarantined tests into `own`, and the list
// that found it is written again, so that it is marked as used and stays
// beside the pass; `print` takes its line. Returns whether it
// did; a restore that fails counts as no entry.
async function reuseUnit(record, dir, spec, cached, own, { runCache, baseDir, reportsDir }, print) {
  // At the restore and at the list's write, under the cache's lock, the
  // checkout is still clean and at the tree of the keys.
  const allowed = unchangedNow(baseDir, runCache);
  for (const { key, list, identity } of await unitKeys(record.name, spec, cached, runCache)) {
    const entry = await runCache.cache.lookup(key, passReports(spec), identity);
    if (!entry || !(await restoreUnit(entry, dir, spec, runCache, allowed, reportsDir))) continue;
    if (list) await runCache.cache.writeList(cached.id(record.name), list, allowed);
    takePass(`unit ${record.name}`, entry, record, own, print);
    return true;
  }
  return false;
}

// Restores the reports of the unit's stored pass `entry` into the unit's
// directory `dir`, at the paths of `spec.reports`, while `allowed()` (the
// cache's restore). Returns whether it did; a failure goes to the cache's
// failures, and the unit runs. Every write stays in the run's own directories
// below `root`: the unit's directory is made new, so what `list` left there
// (a symbolic link too) has no effect.
async function restoreUnit(entry, dir, spec, runCache, allowed, root) {
  const restored = `${dir}.cached`;
  try {
    await realDirectories(root, dirname(dir), true);
    if (!(await runCache.cache.restore(entry, restored, allowed))) return false;
    await freshDirectory(root, dir);
    for (const report of reportFiles(spec.reports)) {
      const to = resolve(dir, report.path);
      await realDirectories(dir, dirname(to), true);
      await rename(join(restored, report.name), to);
    }
    return true;
  } catch (error) {
    runCache.failed(dir, error);
    return false;
  } finally {
    await removeCacheDirectory(restored, runCache.failed);
  }
}

// Stores the pass of each unit of `passed` (indexes of `stage.units`), which
// ran in this run, with its two reports, when setup did not fail and the
// checkout is still clean and at the tree of the keys. A unit's key is made
// from the inputs that its run left (README "The result cache"); a unit of
// `whole_tree`, and a unit that left no valid inputs, is stored under the key
// of the tree, and its lists of inputs go: the passes under their keys are
// passes of earlier runs, and are not found again. One line names the units
// that left no valid inputs. For a stage that sets `recorder`, `opens` is
// its record of opened files (unitStage): with a problem, no unit has valid
// inputs, and noRecord prints the problem in place of the units. Returns the
// number of passes that it stored.
async function storeUnits(name, spec, passed, { dirs, outcomes, own, stage, cached, opens }, context) {
  const { runCache, baseDir } = context;
  if (passed.length === 0) return 0;
  if (context.setupFailed()) {
    console.log(`ci-cd: stage ${name}: no unit is stored: setup failed in this run`);
    return 0;
  }
  const { units } = spec;
  const noInputs = [];
  // Before each unit and at each write, under the cache's lock, the checkout
  // is still clean and at the tree of the keys; once it is not, no unit is
  // stored from then on.
  let storedUnits = 0;
  const unchanged = () => unchangedFor(name, `no ${storedUnits > 0 ? 'more ' : ''}unit is stored`, baseDir, runCache);
  const allowed = unchangedNow(baseDir, runCache);
  for (const index of passed) {
    if (!unchanged()) break;
    const record = stage.units[index];
    const id = cached.id(record.name);
    // The unit passed, so each report is a file of its own inside its directory.
    const { files, missing } = await unitReportFiles(dirs[index], unitReportPaths(spec), context.reportsDir);
    if (missing.length > 0) {
      runCache.failed(dirs[index], new Error(`its report ${missing[0]} is no longer a file of its own`));
      continue;
    }
    let key = cached.treeKey(id);
    let list = null;
    if (!units.whole_tree.includes(record.name)) {
      let inputs = await unitInputs(index, dirs[index], units.inputs, opens, [...files.values()], context);
      if (opens?.problem) {
        inputs = { problem: opens.problem };
      } else if ('problem' in inputs) {
        noInputs.push(`${record.name} (${inputs.problem})`);
      }
      if ('problem' in inputs) {
        // This run is the latest of the unit, and its inputs are not known:
        // no earlier list may find a pass for it after a change.
        if (!(await runCache.cache.dropLists(id, allowed))) {
          if (!unchanged()) break;
          continue;
        }
      } else {
        list = cached.files.tracked(inputs.files);
        // A pass under a list key that has no list is one that no forced run
        // finds, so a list that cannot be written stores no pass.
        const listName = await runCache.cache.writeList(id, list, allowed);
        if (!listName) {
          if (!unchanged()) break;
          continue;
        }
        key = cached.listKey(id, { name: listName, files: list });
      }
    }
    if (!unchanged()) break;
    const reports = `${dirs[index]}.store`;
    try {
      // A new directory of the run's own: what a unit left under that name
      // goes, so that no extra file is stored and no copy goes through a link.
      await freshDirectory(context.reportsDir, reports);
      for (const report of reportFiles(spec.reports)) {
        await copyFile(files.get(report.path), join(reports, report.name), constants.COPYFILE_EXCL);
      }
      const stored = await runCache.cache.store(
        {
          ...runCache.parts,
          stage: name,
          unit: record.name,
          key,
          commit: runCache.commit,
          result: {
            seconds: record.seconds,
            exit_code: outcomes.get(index).code,
            reran: record.reran,
          },
          flakes: own[index].flakes,
          quarantined: own[index].quarantined,
        },
        reports,
        passReports(spec),
        cached.identity(record.name, list),
        allowed,
      );
      if (stored) {
        runCache.stored = true;
        storedUnits += 1;
      } else if (!unchanged()) {
        break;
      }
    } catch (error) {
      // The copy of a report failed: the cache is an aid, so the unit is not stored and the stage goes on.
      runCache.failed(reports, error);
    } finally {
      await removeCacheDirectory(reports, runCache.failed);
    }
  }
  if (noInputs.length > 0) {
    console.log(`ci-cd: stage ${name}: no valid inputs from the unit ${noInputs.join(', ')}: each one ${AGAIN}`);
  }
  return storedUnits;
}

// The end of the line of a unit with no valid inputs, and of a stage with no record.
const AGAIN = "is stored under the tree's key, and runs again after any commit";

// For a stage whose record of opened files `opens` (unitStage) is missing or
// incomplete: no unit of the stage keeps a list of inputs, so each one runs
// again after any commit. A unit that ran was stored under the tree's key, or
// not at all (`stored` counts them); this removes the lists of each unit that
// the stage reused, which an earlier record made. Prints one line with the
// reason, also when no unit was stored.
async function noRecord(name, stage, opens, stored, { cached, pending }, context) {
  const { runCache, baseDir } = context;
  const allowed = unchangedNow(baseDir, runCache);
  for (const [index, record] of stage.units.entries()) {
    if (pending.includes(index) || record.cache !== 'reused') continue;
    await runCache.cache.dropLists(cached.id(record.name), allowed);
  }
  const reason = opens.problem.replace(/\s*\n\s*/g, ' ');
  const what = stored > 0 ? `each unit ${AGAIN}` : 'no unit is stored';
  console.log(`ci-cd: stage ${name}: no record of opened files (${reason}): ${what}`);
}

// The files that the unit `index`, whose directory is `dir`, read, by the
// stage's `inputs`: for a stage that sets `recorder`, the files of the record
// `opens` (unitStage) under the scope number of the unit's last run, and the
// files of its inputs file or its V8 coverage when the stage sets one
// (readUnitInputs, with the unit's `reports`). Else the problem that makes
// them no valid inputs. The inputs file or V8 coverage is read first, so that
// a V8 coverage directory goes also when the record gives no inputs.
async function unitInputs(index, dir, inputs, opens, reports, { runCache, reportsDir }) {
  const own =
    inputs.file === undefined && inputs.v8_coverage === undefined
      ? { files: [] }
      : await readUnitInputs(dir, inputs, runCache.failed, reports, reportsDir);
  if (!opens || 'problem' in own) return own;
  const number = opens.numbers.get(index);
  if (!number) return { problem: 'its scope gave no number' };
  // A unit can open very many files: concat takes the list as one value.
  return { files: opens.recorder.files(number).concat(own.files) };
}

// Runs a test stage's commands once and collects its reports, for runVerdict.
// Returns `passed`, whether the commands passed, `whole`, whether every command
// ran and every report was collected, and `missing`, the paths of the reports
// that were not. A run keeps the reports it wrote.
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
  const collected = reports.map((report) => ({ ...report, optional: true }));
  const copied = await runner.copyArtifacts(collected, stageDir, collectedDir);
  const missing = reports.filter((report) => !copied.includes(join(collectedDir, report.name)));
  return {
    passed: stage.exit_code === 0,
    whole: outcome.complete === true && missing.length === 0,
    missing: missing.map((report) => report.path),
  };
}

// The directory an action's or a stage's commands run in.
export function workingDirectory(baseDir, spec) {
  return resolve(baseDir, spec.working_directory || '.');
}

// The testcases of the JUnit reports at `paths`, which a test stage's or a
// unit's last run left, joined; null when one is missing or cannot be read (a
// run killed while it wrote it): the other reports cannot tell a missing
// report's results. `label` names the stage or the unit in the output.
async function collectedTestcases(label, spec, paths, { baseDir }) {
  if (!paths.every((path) => existsSync(path))) return null;
  const testcases = [];
  for (const path of paths) {
    try {
      testcases.push(
        ...(await readJunit(path, {
          root: baseDir,
          dir: workingDirectory(baseDir, spec),
        })),
      );
    } catch (error) {
      console.error(`ci-cd: ${label}: ${error.message}`);
      return null;
    }
  }
  return testcases;
}

// Whether a failed run of a test stage (runTests) or of a unit passes by the
// quarantine rule: it is whole, and its failed testcases are all quarantined.
// A run with a command that did not run, a missing report, or no failed
// testcase (a crash, a timeout, a report that cannot be read) is a failure.
function onlyQuarantinedFailed(label, run, testcases, { quarantine }) {
  if (!run.whole) {
    console.error(`ci-cd: ${label}: a command did not run, or a report is missing: the quarantine rule does not apply`);
    return false;
  }
  const failed = [...idsWith(testcases, 'failed')];
  if (failed.length === 0) {
    console.error(`ci-cd: ${label}: its commands failed, and its JUnit report names no failed test`);
    return false;
  }
  const counted = failed.filter((id) => !quarantine.has(id));
  if (counted.length > 0) {
    console.error(`ci-cd: ${label}: failed tests: ${counted.join(', ')}`);
    return false;
  }
  return true;
}

// Each quarantined test that failed in a run of the stage `name`, or of one of
// its units, goes in gate.json `quarantined` with its bug, once per stage,
// whatever the stage's verdict.
function recordQuarantined(name, label, testcases, context) {
  const { quarantine } = context;
  for (const id of idsWith(testcases, 'failed')) {
    if (!quarantine.has(id)) continue;
    // A unit names each of its quarantined tests once, a whole stage each of its own.
    const named = quarantineIndex((context.own ?? context).quarantined).has(testKey({ stage: name, id }));
    keepTests(
      {
        flakes: [],
        quarantined: [{ stage: name, id, bug: quarantine.get(id) }],
      },
      context,
    );
    if (!named) console.log(`ci-cd: ${label}: quarantined test failed, ignored: ${id} (${quarantine.get(id)})`);
  }
}

// Puts the flakes and the quarantined tests of `tests` in gate.json's lists
// `context.flakes` and `context.quarantined` at once, so that they stay when
// the stage fails later, and in `context.own`, a unit's lists for its stored
// pass, when it is a unit's context. A quarantined test goes in a list once
// per stage, whatever the stage's verdict.
function keepTests(tests, context) {
  for (const into of context.own ? [context, context.own] : [context]) {
    // One at a time: an entry may list more tests than a call takes arguments.
    for (const flake of tests.flakes) into.flakes.push(flake);
    const index = quarantineIndex(into.quarantined);
    for (const test of tests.quarantined) {
      const key = testKey(test);
      if (index.has(key)) continue;
      index.add(key);
      into.quarantined.push(test);
    }
  }
}

// The stage and ID of each test of each list of quarantined tests that
// keepTests adds to, so that a test is looked up without a scan of the list.
const quarantineIndexes = new WeakMap();

// The index of the list `quarantined` (testKey of each test), made on its first use.
function quarantineIndex(quarantined) {
  let index = quarantineIndexes.get(quarantined);
  if (!index) {
    index = new Set(quarantined.map(testKey));
    quarantineIndexes.set(quarantined, index);
  }
  return index;
}

// One string for the stage and the ID of a test.
function testKey({ stage, id }) {
  return JSON.stringify([stage, id]);
}

// Each test of the stage `name` that failed in the first run and passed in
// the rerun is a flake, for gate.json `flakes`. Two testcases can share an
// ID: while one of them still fails in the rerun, the ID is no flake. A
// quarantined test is not one either: its bug is already open.
function recordFlakes(name, label, first, rerun, context) {
  const { quarantine } = context;
  const passed = idsWith(rerun, 'passed');
  const failedAgain = idsWith(rerun, 'failed');
  for (const id of idsWith(first, 'failed')) {
    if (!passed.has(id) || failedAgain.has(id) || quarantine.has(id)) continue;
    keepTests({ flakes: [{ stage: name, id }], quarantined: [] }, context);
    console.log(`ci-cd: ${label}: flaky test, failed and then passed: ${id}`);
  }
}

// The IDs of the testcases (collectedTestcases) with `status`, each once; none
// for a run that left no report.
function idsWith(testcases, status) {
  return new Set((testcases ?? []).filter((test) => test.status === status).map((test) => test.id));
}

// The coverage stage (lib/coverage.mjs) on the coverage reports the test stages
// collected in this run, and on the coverage report of each unit of a test
// stage with units; its figures go in `context.coverage`, for gate.json.
async function coverageStage(spec, context) {
  const { config, baseDir, runner, reportsDir, commit, unitDirs } = context;
  const collected = [];
  for (const stage of [...TEST_STAGES].filter((name) => !config.stages[name].skip)) {
    const { reports, units } = config.stages[stage];
    if (units) {
      // A unit's coverage report counts only as a file of its own inside its directory.
      for (const dir of unitDirs.get(stage) ?? []) {
        const { files } = await unitReportFiles(dir, unitReportPaths(config.stages[stage]), reportsDir);
        if (files.has(reports.coverage))
          collected.push({
            stage,
            item: null,
            path: files.get(reports.coverage),
          });
      }
      continue;
    }
    for (const report of reportFiles(reports).filter((each) => each.kind === 'coverage')) {
      collected.push({
        stage,
        item: report.item,
        path: join(reportsDir, stage, report.name),
      });
    }
  }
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
      return {
        kind,
        path,
        item,
        name: `${kind}${item ? `-${item}` : ''}${extension}`,
      };
    });
  return [...named('junit', junit), ...named('coverage', coverage)];
}

// The name under which a test stage that runs again keeps the first run's
// JUnit report `name` (testStage): junit.first.xml or junit-<n>.first.xml.
function firstRunName(name) {
  return name.replace(/\.xml$/, '.first.xml');
}

// The reports of a stored pass of the stage `spec`, or of one of its units,
// as the cache checks them (lib/cache.mjs ReportNames): each report that the
// stage collects, and each first-run JUnit report that a stage that ran again
// keeps. A unit that ran again keeps no first-run report. None for a stage
// that is no test stage, which has no reports.
function passReports(spec) {
  if (!spec.reports) return { required: [], retried: [] };
  const reports = reportFiles(spec.reports);
  return {
    required: reports.map((report) => report.name),
    retried: spec.units ? [] : junitReports(spec).map((report) => firstRunName(report.name)),
  };
}

// The paths of the reports of a unit of the test stage `spec`, taken from the
// unit's directory: its JUnit report first, then its coverage report.
function unitReportPaths(spec) {
  return reportFiles(spec.reports).map((report) => report.path);
}

// The JUnit reports of the test stage `spec` (reportFiles).
function junitReports(spec) {
  return reportFiles(spec.reports).filter((report) => report.kind === 'junit');
}
