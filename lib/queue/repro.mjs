// The repro command (F-203 Design §4 and §5). On the machine where it runs, it
// runs a recorded job again, with the record's image, on a checkout of each
// repo whose tree is the record's. It rebuilds each candidate from the
// record's commits, so it needs no access to the queue's bare clones. With
// --vm, it sends a repro request, and the queue runs the job on a new VM.
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fail } from '../runner-error.mjs';
import { validateQueueRecord } from '../schemas.mjs';
import { GATE_RESULT, artifactsReportsDir } from '../stages.mjs';
import { candidateRef, mergeCommit } from './candidates.mjs';
import { inClone } from './git.mjs';
import { gateCommand } from './job.mjs';
import { runProcess } from './process.mjs';
import { gateVerdict, notReproducible, readGate } from './records.mjs';
import { clonePath, newJobId, sendRequest } from './requests.mjs';

/**
 * Reads a job record (the queue's copy or the published one) and checks it
 * against the record schema.
 * @param {string} path
 * @returns {Promise<import('./records.mjs').QueueRecord>}
 */
export async function readRecordFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') fail(`queue record not found: ${path}`);
    throw error;
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    fail(`Malformed JSON in ${path}: ${error.message}`);
  }
  const errors = await validateQueueRecord(record);
  if (errors.length > 0) fail(`${path} is not a queue record:\n${errors.map((line) => `- ${line}`).join('\n')}`);
  return record;
}

/**
 * Runs the recorded job again on this machine, and resolves to the exit code:
 * 0 when every repo's gate passes, 1 otherwise. The gates' output goes to the
 * terminal and to `<run>/artifacts/<name>.log`.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   record: import('./records.mjs').QueueRecord,
 *   git: import('./git.mjs').QueueGit,
 *   log: (line: string) => void,
 * }} options
 * @returns {Promise<number>}
 * @throws a RunnerError when the job ran no gate, a repo is not in the config,
 *   or a rebuilt candidate's tree is not the record's.
 */
export async function reproduce({ config, record, git, log }) {
  const id = record.job;
  checkReproducible(config, record);

  const run = await mkdtemp(join(tmpdir(), `ci-cd-repro-${id}-`));
  log(`job ${id}: the repro runs in ${run}`);
  const work = join(run, 'work');
  const artifacts = join(run, 'artifacts');
  await mkdir(work);
  await mkdir(artifacts);
  for (const repo of record.repos) await checkout({ git, config, run, id, repo });

  const results = [];
  for (const { name } of record.repos) {
    const command = gateCommand({ image: record.image, name, work, artifacts });
    await runGate({ command, log: join(artifacts, `${name}.log`) });
    results.push(await readGate(name, join(artifactsReportsDir(join(artifacts, name)), GATE_RESULT)));
  }
  const { verdict, error } = gateVerdict(results);
  if (error) log(`job ${id}: ${error}`);
  log(`job ${id}: the repro's verdict is ${verdict}; artifacts in ${artifacts}`);
  return verdict === 'pass' ? 0 : 1;
}

/**
 * Sends a repro request for the recorded job (F-203 Design §5 item 2): the
 * queue runs the job again on a new VM, with the record's image and
 * candidates. The request is an annotated tag on each repo's `requested`
 * commit, pushed to refs/queue/<new job ID>. The result comes back as the new
 * job's record. Resolves to the exit code, 0.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   record: import('./records.mjs').QueueRecord,
 *   git: import('./git.mjs').QueueGit,
 *   log: (line: string) => void,
 * }} options
 * @returns {Promise<number>}
 * @throws a RunnerError when the job ran no gate or a repo is not in the config;
 *   an Error when a fetch, a tag or a push fails. When the request already
 *   reached a repo, the Error names the new job ID and those repos.
 */
export async function requestRepro({ config, record, git, log }) {
  checkReproducible(config, record);
  const id = newJobId();
  const request = { kind: 'repro', repos: record.repos.map(({ name }) => name), reproduces: record.job };
  // The tags are made in bare clones of a run directory, which the command removes.
  const run = await mkdtemp(join(tmpdir(), `ci-cd-repro-${record.job}-`));
  const sent = [];
  try {
    const runConfig = { ...config, work_dir: run };
    for (const { name, requested } of record.repos) {
      await fetchCommits({ git, config: runConfig, name, commits: [requested] });
      await sendRequest({ git, config: runConfig, name, id, commit: requested, request });
      sent.push(name);
    }
  } catch (error) {
    if (sent.length === 0) throw error;
    // The queue rejects a request that is not in every repo of its set, and deletes its refs.
    throw new Error(
      `repro job ${id}: the request reached ${sent.join(', ')} only, and the queue rejects it after request_timeout_minutes (${config.request_timeout_minutes}): ${error.message}`,
      { cause: error },
    );
  } finally {
    // A run directory left behind harms nothing, and its removal must not hide the result.
    await rm(run, { recursive: true, force: true }).catch((error) =>
      log(`could not remove the run directory ${run}: ${error.message}`),
    );
  }
  log(`queued repro job ${id} of job ${record.job}`);
  return 0;
}

// Stops the command when the recorded job cannot run again: it ran no gate,
// or the config does not serve a repo of the record.
function checkReproducible(config, record) {
  const cannot = notReproducible(record);
  if (cannot) fail(cannot);
  const unknown = record.repos.filter(({ name }) => !Object.hasOwn(config.repos, name)).map(({ name }) => name);
  if (unknown.length > 0) fail(`job ${record.job}: the queue config serves no repo ${unknown.join(', ')}`);
}

/**
 * Makes the bare clone `<work_dir>/repos/<name>.git` and fetches `commits`
 * into it by commit ID (git protocol v2 fetches a commit by its ID).
 * @param {{ git: import('./git.mjs').QueueGit, config: import('./config.mjs').QueueConfig, name: string, commits: string[] }} options
 * @returns {Promise<{ clone: string, inBare: ReturnType<typeof inClone> }>}
 */
async function fetchCommits({ git, config, name, commits }) {
  const clone = clonePath(config, name);
  const inBare = inClone(git, clone, name);
  const created = await git(['init', '--bare', '--quiet', '--initial-branch=main', clone]);
  if (!created.ok) throw new Error(`${name}: git init failed: ${created.stderr}`);
  await inBare(['fetch', '--quiet', '--no-tags', config.repos[name].url, ...new Set(commits)], { remote: true });
  return { clone, inBare };
}

// Design §4 items 3 and 4: fetches the repo's base and requested commits into
// a bare clone in the run directory, rebuilds the candidate from the record's
// data, checks its tree, and checks it out in <run>/work/<name>, a clone whose
// origin/main is the recorded base.
async function checkout({ git, config, run, id, repo: { name, base, requested, candidate, tree } }) {
  const { clone, inBare } = await fetchCommits({
    git,
    config: { ...config, work_dir: run },
    name,
    commits: [base, requested],
  });
  let rebuilt = candidate;
  if (candidate !== requested && candidate !== base) {
    const merged = await mergeCommit({ git, clone, name, base, requested, jobId: id });
    if ('conflict' in merged)
      fail(`job ${id}: ${name}: the merge of the recorded commits conflicts in ${merged.conflict}`);
    rebuilt = merged.commit;
  }
  const rebuiltTree = await inBare(['rev-parse', `${rebuilt}^{tree}`]);
  if (rebuiltTree !== tree) {
    fail(`job ${id}: ${name}: the rebuilt candidate's tree is ${rebuiltTree}, not the record's ${tree}`);
  }
  await inBare(['update-ref', 'refs/heads/main', base]);
  await inBare(['update-ref', candidateRef(id), rebuilt]);
  const checkoutDir = join(run, 'work', name);
  const cloned = await git(['clone', '--quiet', clone, checkoutDir]);
  if (!cloned.ok) throw new Error(`${name}: git clone failed: ${cloned.stderr}`);
  await inClone(git, checkoutDir, name)(['checkout', '--quiet', rebuilt]);
}

// Runs one repo's gate command, and writes its output to the terminal and to
// the file `log`. The verdict comes from gate.json, not from the exit code.
async function runGate({ command: [command, ...args], log }) {
  const file = createWriteStream(log);
  const gate = runProcess(command, args, { stream: true });
  gate.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    file.write(chunk);
  });
  let wroteErrors = false;
  gate.stderr.on('data', (chunk) => {
    wroteErrors = true;
    process.stderr.write(chunk);
    file.write(chunk);
  });
  const result = await gate.result;
  // A command that could not start, or was killed, may write nothing; its result says why.
  if (result.code === null && !wroteErrors) {
    process.stderr.write(`${result.stderr}\n`);
    file.write(`${result.stderr}\n`);
  }
  await new Promise((resolve) => file.end(resolve));
}
