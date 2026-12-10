// A queue job (F-197 Design §3): the candidates, the reuse of a passing record
// with the same trees, and the run of every repo's `ci gate --mode full` on one
// VM. Both steps end in the job's record. A repro job (F-203 Design §5) takes
// its candidates and its image from the record of the job it runs again.
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { RunnerError } from '../runner-error.mjs';
import { GATE_RESULT, artifactsReportsDir } from '../stages.mjs';
import { buildCandidate, candidateRef } from './candidates.mjs';
import { inClone } from './git.mjs';
import {
  gateVerdict,
  jobRecord,
  notReproducible,
  readGate,
  readRecordFile,
  readRecords,
  recordPath,
} from './records.mjs';
import { clonePath } from './requests.mjs';

/**
 * A job whose candidates are built and that needs a VM. `image`: the job
 * image its gates run in.
 * @typedef {{
 *   job: import('./requests.mjs').QueueJob,
 *   started: Date,
 *   candidates: import('./candidates.mjs').Candidate[],
 *   image: string,
 * }} PreparedJob
 */

/**
 * Builds the job's candidates. A merge conflict ends the job with verdict
 * `fail`. A passing record with the same reuse key ends it with a pass that
 * names that record's job in `reused_from`. Otherwise the job needs a VM. A
 * repro job takes its candidates from the record it reproduces instead
 * (prepareRepro).
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   git: import('./git.mjs').QueueGit,
 *   job: import('./requests.mjs').QueueJob,
 * }} options
 * @returns {Promise<{ record: import('./records.mjs').QueueRecord } | { prepared: PreparedJob }>}
 * @throws when git fails; the job keeps its refs, and the next poll tries again.
 */
export async function prepareJob({ config, git, job }) {
  if (job.kind === 'repro') return prepareRepro({ config, git, job });
  const started = new Date();
  const candidates = [];
  const conflicts = [];
  const repos = [];
  for (const repo of job.repos) {
    const built = await buildCandidate({
      git,
      clone: clonePath(config, repo.name),
      url: config.repos[repo.name].url,
      jobId: job.id,
      kind: job.kind,
      repo,
    });
    if ('conflict' in built) {
      conflicts.push(`${repo.name}: the merge with main conflicts in ${built.conflict}`);
      repos.push({ ...repo, base: built.base });
    } else {
      candidates.push(built.candidate);
      repos.push(built.candidate);
    }
  }
  const fields = { job: job.id, kind: job.kind, started };
  if (conflicts.length > 0) {
    return {
      record: jobRecord({ ...fields, verdict: 'fail', error: conflicts.join('; '), finished: new Date(), repos }),
    };
  }
  const earlier = await findPassing(config, candidates);
  if (earlier) {
    return {
      record: jobRecord({
        ...fields,
        verdict: 'pass',
        finished: new Date(),
        image: config.job.image,
        reused_from: earlier.job,
        repos: candidates.map((candidate) => ({
          ...candidate,
          gate: earlier.repos.find(({ name }) => name === candidate.name).gate,
        })),
      }),
    };
  }
  return { prepared: { job, started, candidates, image: config.job.image } };
}

/**
 * Prepares a repro job (F-203 Design §5 item 3). Its candidates are the
 * reproduced job's, whose refs/candidates/<job> the queue's bare clones keep;
 * the queue copies each to the repro job's own candidate ref. Its image is the
 * record's. It reuses no pass. A missing, malformed or invalid record (checked
 * against the record schema), a record whose `job` is not the reproduced job, a
 * record that ran no gate, other repos or commits than the record's, or a
 * candidate ref that is gone, names another commit or has another tree than the
 * record's end the job with verdict `error`.
 * @param {Parameters<typeof prepareJob>[0]} options
 * @returns {ReturnType<typeof prepareJob>}
 */
async function prepareRepro({ config, git, job }) {
  const started = new Date();
  const reproduces = job.reproduces;
  const ended = (error) => ({
    record: jobRecord({
      job: job.id,
      kind: job.kind,
      reproduces,
      verdict: 'error',
      error,
      started,
      finished: new Date(),
      repos: job.repos,
    }),
  });
  let record;
  try {
    record = await readRecordFile(recordPath(config.records_dir, reproduces));
  } catch (error) {
    // A missing, malformed or invalid record; any other error keeps the refs, and the next poll tries again.
    if (!(error instanceof RunnerError)) throw error;
    return ended(`job ${reproduces}: ${error.message}`);
  }
  if (record.job !== reproduces) return ended(`job ${reproduces}: its record names job ${record.job}`);
  const cannot = notReproducible(record);
  if (cannot) return ended(cannot);
  const names = (repos) => repos.map(({ name }) => name).join(', ');
  if (names(job.repos) !== names(record.repos)) {
    return ended(`the request's repos are ${names(job.repos)}, and job ${reproduces}'s are ${names(record.repos)}`);
  }
  const ref = candidateRef(reproduces);
  for (const [index, { name, requested, candidate, tree }] of record.repos.entries()) {
    if (job.repos[index].requested !== requested) {
      return ended(
        `${name}: the request names ${job.repos[index].requested}, and job ${reproduces}'s record ${requested}`,
      );
    }
    const clone = clonePath(config, name);
    // With --verify --quiet, exit 1 means the clone has no such ref.
    const kept = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: clone });
    if (!kept.ok && kept.code !== 1) throw new Error(`${name}: git rev-parse ${ref} failed: ${kept.stderr}`);
    if (!kept.ok) return ended(`${name}: ${ref} is gone from the queue's bare clone`);
    if (kept.stdout !== candidate) return ended(`${name}: ${ref} names ${kept.stdout}, not the record's ${candidate}`);
    const keptTree = await inClone(git, clone, name)(['rev-parse', `${candidate}^{tree}`]);
    if (keptTree !== tree) return ended(`${name}: ${ref}'s tree is ${keptTree}, not the record's ${tree}`);
  }
  for (const { name, candidate } of record.repos) {
    await inClone(git, clonePath(config, name), name)(['update-ref', candidateRef(job.id), candidate]);
  }
  const candidates = record.repos.map(({ name, requested, base, candidate, tree }) => ({
    name,
    requested,
    base,
    candidate,
    tree,
  }));
  return { prepared: { job, started, candidates, image: record.image } };
}

/**
 * The reuse key (D5 item 4): the job image and the sorted list of (repo, tree).
 * @param {string | null} image
 * @param {{ name: string, tree: string | null }[]} repos
 */
function reuseKey(image, repos) {
  const trees = repos.map(({ name, tree }) => [name, tree]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([image, trees]);
}

// The oldest record in records_dir with verdict pass and the candidates' reuse key.
async function findPassing(config, candidates) {
  const key = reuseKey(config.job.image, candidates);
  // Job IDs sort by time, so the first match is the oldest.
  const records = await readRecords(config.records_dir);
  return records.find((record) => record.verdict === 'pass' && reuseKey(record.image, record.repos) === key) ?? null;
}

/**
 * Runs the prepared job on one VM: streams each candidate's bundle in, clones
 * it, runs each repo's gate in the job image in `repos` order, collects the
 * artifacts and destroys the VM. `job.timeout_minutes` runs from the wait for
 * a VM slot: a job that runs past it loses its VM, or makes none, and gets
 * verdict `error`. Resolves to the job's record, or to
 * null when the queue stops: the job then writes no record, and its refs stay.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   git: import('./git.mjs').QueueGit,
 *   pool: ReturnType<typeof import('./provider.mjs').createVmPool>,
 *   provider: import('./provider.mjs').Provider,
 *   prepared: PreparedJob,
 *   stopping: AbortSignal,
 *   log: (line: string) => void,
 * }} options
 * @returns {Promise<import('./records.mjs').QueueRecord | null>}
 */
export async function runJob({ config, git, pool, provider, prepared, stopping, log }) {
  const { job, started, candidates, image } = prepared;
  const artifacts = join(config.artifacts_dir, job.id);
  const record = (fields) =>
    jobRecord({
      job: job.id,
      kind: job.kind,
      reproduces: job.reproduces,
      started,
      finished: new Date(),
      image,
      artifacts,
      repos: candidates,
      ...fields,
    });

  // The time limit runs from the wait for a VM slot to the job's result, so a
  // provider that makes no VM does not hold the request forever.
  // A timer, not AbortSignal.timeout(), so that a --once run stays alive while
  // the job waits; the job clears it when it no longer waits.
  const clock = new AbortController();
  const timer = setTimeout(() => clock.abort(new Error('time limit')), config.job.timeout_minutes * 60_000);
  const limit = AbortSignal.any([stopping, clock.signal]);
  const timedOut = `the job ran past job.timeout_minutes (${config.job.timeout_minutes})`;
  const noVm = `no VM was ready within job.timeout_minutes (${config.job.timeout_minutes}): no VM slot was free, or the VM create did not end`;
  const release = (vm) =>
    pool.release(vm).catch((error) => log(`job ${job.id}: could not destroy VM ${vm.id}: ${error.message}`));
  const acquiring = pool.acquire(job.id, config.job.size, limit);
  let vm;
  try {
    vm = await untilAborted(acquiring, limit);
  } catch (error) {
    clearTimeout(timer);
    // A create that the limit cut off gives its VM back when it ends.
    if (limit.aborted) acquiring.then(release, () => {});
    if (stopping.aborted) return null;
    const why = limit.aborted ? noVm : `the provider could not make a VM: ${error.message}`;
    return record({ verdict: 'error', error: why, image: null, artifacts: null });
  }
  let failure = null;
  try {
    await untilAborted(runOnVm({ config, git, provider, vm, job, candidates, image, artifacts }), limit);
  } catch (error) {
    failure = limit.aborted ? timedOut : error.message;
  } finally {
    clearTimeout(timer);
    await release(vm);
  }
  // A stop at any point before the result, the release included, leaves no record.
  if (stopping.aborted) return null;
  if (failure) return record({ verdict: 'error', error: failure });

  const results = [];
  for (const { name } of candidates) {
    results.push(await readGate(name, join(artifactsReportsDir(join(artifacts, name)), GATE_RESULT)));
  }
  if (stopping.aborted) return null;
  return record({
    ...gateVerdict(results),
    repos: candidates.map((candidate, index) => ({ ...candidate, gate: results[index].gate })),
  });
}

// Resolves or rejects as `work` does, or rejects when `signal` aborts first.
// Work that the signal cut off goes on, and its result is dropped.
function untilAborted(work, signal) {
  work.catch(() => {});
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * The command that runs a repo's `ci gate --mode full` in the job image: the
 * repo's checkout is `<work>/<name>`, and its artifacts go to
 * `<artifacts>/<name>`. The VM run and the repro command both run it.
 * @param {{ image: string, name: string, work: string, artifacts: string }} options
 *   `work` and `artifacts`: directories of the machine that runs docker.
 * @returns {string[]} the command and its arguments
 */
export function gateCommand({ image, name, work, artifacts }) {
  const volumes = ['/var/run/docker.sock:/var/run/docker.sock', `${work}:/work`, `${artifacts}:/artifacts`];
  return [
    ...['docker', 'run', '--rm', '--network', 'host', ...volumes.flatMap((volume) => ['-v', volume])],
    ...['-w', `/work/${name}`, '-e', `CI_ARTIFACTS_DIR=/artifacts/${name}`, image, 'ci', 'gate', '--mode', 'full'],
  ];
}

// The run on the VM (Design §3, items 2 to 4, without the destroy). Each
// clone's origin/main is the repo's base, so the gate's base lookup finds the
// main the candidate was built on; for a repro job, the recorded base.
async function runOnVm({ config, git, provider, vm, job, candidates, image, artifacts }) {
  await mkdir(artifacts, { recursive: true });
  for (const { name, candidate, base } of candidates) {
    // The bundle carries main's whole history, which the gate's base lookup
    // needs, and the base: after main is rewritten, neither main nor the
    // candidate may contain it (a repro of an audit job).
    const bundle = git.stream(['bundle', 'create', '-', candidateRef(job.id), 'main', base], {
      cwd: clonePath(config, name),
    });
    let code;
    try {
      code = await provider.run(vm, `cat > /work/${name}.bundle`, { stdin: bundle.stdout });
    } catch (error) {
      bundle.stdout.destroy();
      throw error;
    }
    const made = await bundle.result;
    if (!made.ok) throw new Error(`${name}: git bundle create failed: ${made.stderr}`);
    if (code !== 0) throw new Error(`${name}: the copy of the bundle to the VM exited ${code}`);
    const cloned = await provider.run(
      vm,
      [
        `git clone -q /work/${name}.bundle /work/${name}`,
        `git -C /work/${name} checkout -q ${candidate}`,
        `git -C /work/${name} update-ref refs/remotes/origin/main ${base}`,
      ].join(' && '),
    );
    if (cloned !== 0) throw new Error(`${name}: the clone of the bundle on the VM exited ${cloned}`);
  }
  for (const { name } of candidates) {
    // The verdict comes from gate.json, not from the exit code.
    const log = createWriteStream(join(artifacts, `${name}.log`));
    try {
      const command = gateCommand({ image, name, work: '/work', artifacts: '/artifacts' });
      await provider.run(vm, command.join(' '), { onOutput: (chunk) => log.write(chunk) });
    } finally {
      await new Promise((resolve) => log.end(resolve));
    }
  }
  await provider.collect(vm, '/artifacts', artifacts);
}
