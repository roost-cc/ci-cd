// The queue's records: one file per job, <records_dir>/<job-id>.json, schema
// ci-cd-queue-record/v1. The queue writes a record once, when the job ends, and
// never deletes one. It publishes each record through the config's publish
// command, and runs that command again at each poll until it exits 0.
import { spawn } from 'node:child_process';
import { access, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Marks a record whose publish command has not yet exited 0.
const UNPUBLISHED = '.unpublished';

/**
 * @typedef {object} QueueRecord
 * @property {'ci-cd-queue-record/v1'} schema
 * @property {string} job
 * @property {'test-only' | 'landing' | null} kind
 * @property {'pass' | 'fail' | 'error' | 'rejected'} verdict
 * @property {string | null} error
 * @property {string} started
 * @property {string} finished
 * @property {string | null} image
 * @property {string | null} reused_from
 * @property {{ name: string, requested: string | null, base: string | null, candidate: string | null, tree: string | null, gate: object | null }[]} repos
 * @property {{ state: 'landed' | 'stopped', steps: object[] } | null} landing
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
 * The record of a request that the queue rejects. No gate ran, so only the
 * commits that the request's refs name are known.
 * @param {{ job: string, kind: QueueRecord['kind'], error: string, started: Date, finished: Date, repos: { name: string, requested: string | null }[] }} fields
 * @returns {QueueRecord}
 */
export function rejectedRecord({ job, kind, error, started, finished, repos }) {
  return {
    schema: 'ci-cd-queue-record/v1',
    job,
    kind,
    verdict: 'rejected',
    error,
    started: started.toISOString(),
    finished: finished.toISOString(),
    image: null,
    reused_from: null,
    repos: repos.map(({ name, requested }) => ({
      name,
      requested,
      base: null,
      candidate: null,
      tree: null,
      gate: null,
    })),
    landing: null,
    artifacts: null,
  };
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
  const { ok, status, output } = await run(command, [...args, recordPath(config.records_dir, jobId)]);
  if (ok) {
    await rm(markerPath(config.records_dir, jobId), { force: true });
    return;
  }
  log(`job ${jobId}: the publish command ${status}; the next poll runs it again${output ? `:\n${output}` : ''}`);
}

// Runs a command; resolves to whether it exited 0, how it ended, and its output.
function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    let settled = false;
    const settle = (ok, status) => {
      if (settled) return;
      settled = true;
      resolve({ ok, status, output: Buffer.concat(output).toString('utf8').trim() });
    };
    // The command could not start, for example when it does not exist.
    child.on('error', (error) => settle(false, `could not start: ${error.message}`));
    child.on('close', (code, signal) =>
      settle(code === 0, code === null ? `was killed by ${signal}` : `exited ${code}`),
    );
  });
}
