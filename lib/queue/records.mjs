// The queue's records: one file per job, <records_dir>/<job-id>.json, schema
// ci-cd-queue-record/v1. The queue writes a record once, when the job ends, and
// never deletes one. It publishes each record through the config's publish
// command, and runs that command again at each poll until it exits 0.
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { fail } from '../runner-error.mjs';
import { validateGate, validateQueueRecord } from '../schemas.mjs';
import { runProcess } from './process.mjs';

// Marks a record whose publish command has not yet exited 0.
const UNPUBLISHED = '.unpublished';

/**
 * @typedef {object} QueueRecord
 * @property {'ci-cd-queue-record/v1'} schema
 * @property {string} job
 * @property {import('./requests.mjs').QueueKind | null} kind
 * @property {'pass' | 'fail' | 'error' | 'rejected'} verdict
 * @property {string | null} error
 * @property {string} started
 * @property {string} finished
 * @property {string | null} image
 * @property {string | null} reused_from
 * @property {string | null} reproduces  The job that a repro job ran again; null for every other kind.
 * @property {{ name: string, requested: string | null, base: string | null, candidate: string | null, tree: string | null, gate: object | null }[]} repos
 * @property {{ state: 'landed' | 'partial', steps: import('./landing.mjs').LandingStep[] } | null} landing
 * @property {string | null} artifacts
 */

/**
 * @param {string} recordsDir
 * @param {string} jobId
 */
export function recordPath(recordsDir, jobId) {
  return join(recordsDir, `${jobId}.json`);
}

/**
 * Writes `value` as JSON to a temporary file beside `path`, then renames it to
 * `path`, so a reader never sees half a file.
 * @param {string} path
 * @param {unknown} value
 */
export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporary, path);
}

/**
 * Whether the job has a record: a job with a record is finished.
 * @param {string} recordsDir
 * @param {string} jobId
 */
export async function hasRecord(recordsDir, jobId) {
  try {
    await access(recordPath(recordsDir, jobId));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The job's record, or null when the job has none.
 * @param {string} recordsDir
 * @param {string} jobId
 * @returns {Promise<QueueRecord | null>}
 */
export async function readRecord(recordsDir, jobId) {
  try {
    return JSON.parse(await readFile(recordPath(recordsDir, jobId), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Reads a job record (the queue's copy or the published one) and checks it
 * against the record schema. The repro command reads the record it is given
 * with it, and the queue's repro job the record of the job it runs again.
 * @param {string} path
 * @returns {Promise<QueueRecord>}
 * @throws a RunnerError when the file is missing, is not JSON or is not a
 *   queue record.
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
 * Every record in `recordsDir`, in job-ID order; none when the directory does
 * not exist.
 * @param {string} recordsDir
 * @returns {Promise<QueueRecord[]>}
 */
export async function readRecords(recordsDir) {
  let names;
  try {
    names = await readdir(recordsDir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const records = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    records.push(await readRecord(recordsDir, name.slice(0, -'.json'.length)));
  }
  return records;
}

/**
 * A record. A property that `fields` leaves out does not apply, and is null.
 * @param {Partial<Omit<QueueRecord, 'started' | 'finished' | 'repos'>> & {
 *   job: string,
 *   kind: QueueRecord['kind'],
 *   verdict: QueueRecord['verdict'],
 *   started: Date,
 *   finished: Date,
 *   repos: Partial<QueueRecord['repos'][number]>[],
 * }} fields
 * @returns {QueueRecord}
 */
export function jobRecord({ job, kind, verdict, started, finished, repos, ...rest }) {
  return {
    schema: 'ci-cd-queue-record/v1',
    job,
    kind,
    verdict,
    error: rest.error ?? null,
    started: started.toISOString(),
    finished: finished.toISOString(),
    image: rest.image ?? null,
    reused_from: rest.reused_from ?? null,
    reproduces: rest.reproduces ?? null,
    repos: repos.map((repo) => ({
      name: repo.name,
      requested: repo.requested ?? null,
      base: repo.base ?? null,
      candidate: repo.candidate ?? null,
      tree: repo.tree ?? null,
      gate: repo.gate ?? null,
    })),
    landing: rest.landing ?? null,
    artifacts: rest.artifacts ?? null,
  };
}

/**
 * The record of a request that the queue rejects. No gate ran, so only the
 * commits that the request's refs name are known.
 * @param {{ job: string, kind: QueueRecord['kind'], error: string, started: Date, finished: Date, repos: { name: string, requested: string | null }[] }} fields
 * @returns {QueueRecord}
 */
export function rejectedRecord({ job, kind, error, started, finished, repos }) {
  return jobRecord({ job, kind, verdict: 'rejected', error, started, finished, repos });
}

/**
 * Why the recorded job cannot run again: it ran no gate (a rejected request,
 * a merge conflict, or a run that ended before any gate result), so a repo
 * has no `base`, `requested`, `candidate` or `tree`, the record has no image,
 * it has no repos, or no repo has a gate result. Null when it can run again.
 * A record where some repos have a gate result can run again. The repro
 * command and the queue's repro job both check it.
 * @param {QueueRecord} record
 * @returns {string | null}
 */
export function notReproducible(record) {
  const unset = record.repos.find(({ base, requested, candidate, tree }) =>
    [base, requested, candidate, tree].includes(null),
  );
  let why = null;
  if (unset) why = `${unset.name} has no candidate`;
  else if (record.image === null) why = 'the record has no image';
  else if (record.repos.length === 0) why = 'the record has no repos';
  else if (record.repos.every(({ gate }) => gate === null)) why = 'no repo has a gate result';
  if (why === null) return null;
  return `job ${record.job} ran no gate, so there is nothing to reproduce: ${why} (verdict ${record.verdict})`;
}

/**
 * Reads a repo's gate.json and checks it against the gate schema. A missing,
 * unreadable or invalid gate.json is an error, so the job fails closed.
 * @param {string} name the repo
 * @param {string} path
 * @returns {Promise<{ gate: object } | { error: string }>}
 */
export async function readGate(name, path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { error: `${name}: the gate wrote no gate.json` };
    return { error: `${name}: could not read gate.json: ${error.message}` };
  }
  let gate;
  try {
    gate = JSON.parse(text);
  } catch (error) {
    return { error: `${name}: gate.json is not JSON: ${error.message}` };
  }
  const errors = await validateGate(gate);
  if (errors.length > 0) return { error: `${name}: gate.json is not a gate result: ${errors.join('; ')}` };
  return { gate };
}

/**
 * The verdict of a job from its repos' gates (Design §3): `error` when a
 * gate.json is missing or invalid, else `fail` when a gate failed, else `pass`.
 * @param {({ gate: { verdict: 'pass' | 'fail' } } | { error: string })[]} results
 * @returns {{ verdict: 'pass' | 'fail' | 'error', error: string | null }}
 */
export function gateVerdict(results) {
  const errors = results.filter((result) => 'error' in result).map((result) => result.error);
  if (errors.length > 0) return { verdict: 'error', error: errors.join('; ') };
  const failed = results.some((result) => result.gate.verdict === 'fail');
  return { verdict: failed ? 'fail' : 'pass', error: null };
}

/**
 * Writes the job's record and publishes it. The `.unpublished` marker is
 * written before the record, so a queue that stops in between still publishes
 * the record once it is written.
 * @param {import('./config.mjs').QueueConfig} config
 * @param {QueueRecord} record
 * @param {{ log: (line: string) => void }} io
 */
export async function writeRecord(config, record, { log }) {
  await mkdir(config.records_dir, { recursive: true });
  await writeFile(markerPath(config.records_dir, record.job), '');
  await writeJsonAtomic(recordPath(config.records_dir, record.job), record);
  await publish(config, record.job, { log });
}

/**
 * Runs the publish command again for every record that still has its
 * `.unpublished` marker. A marker without a record belongs to a queue that
 * stopped before it wrote the record; writing the record publishes it.
 * @param {import('./config.mjs').QueueConfig} config
 * @param {{ log: (line: string) => void }} io
 */
export async function publishPending(config, { log }) {
  let names;
  try {
    names = await readdir(config.records_dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names.filter((entry) => entry.endsWith(UNPUBLISHED)).sort()) {
    const jobId = name.slice(0, -UNPUBLISHED.length);
    if (await hasRecord(config.records_dir, jobId)) await publish(config, jobId, { log });
  }
}

function markerPath(recordsDir, jobId) {
  return join(recordsDir, `${jobId}${UNPUBLISHED}`);
}

// Runs the publish command with the record's path as its last argument. On
// exit 0 it removes the marker; otherwise the marker stays for the next poll.
async function publish(config, jobId, { log }) {
  const [command, ...args] = config.publish_command;
  const { ok, code, stdout, stderr } = await runProcess(command, [...args, recordPath(config.records_dir, jobId)])
    .result;
  if (ok) {
    await rm(markerPath(config.records_dir, jobId), { force: true });
    return;
  }
  const output = [stdout, stderr].filter(Boolean).join('\n');
  const how = code === null ? 'did not finish' : `exited ${code}`;
  log(`job ${jobId}: the publish command ${how}; the next poll runs it again:\n${output}`);
}
