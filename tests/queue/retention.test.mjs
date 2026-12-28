import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { jobRecord, recordPath, writeJsonAtomic } from '../../lib/queue/records.mjs';
import { removeExpiredArtifacts } from '../../lib/queue/retention.mjs';
import { DAY_MS } from '../../lib/time.mjs';
import { jobId } from './helpers.mjs';

const EXAMPLE = JSON.parse(await readFile(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-09T12:00:00Z');

let dir;
let config;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ci-cd-queue-retention-'));
  config = {
    ...structuredClone(EXAMPLE),
    records_dir: join(dir, 'records'),
    artifacts_dir: join(dir, 'artifacts'),
  };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// Writes a record of job `n` with `verdict`, finished `days` days before NOW,
// and gives the job an artifacts directory with a log.
async function job(n, verdict, days) {
  const id = jobId(n);
  const finished = new Date(NOW - days * DAY_MS);
  const artifacts = join(config.artifacts_dir, id);
  const record = jobRecord({ job: id, kind: 'landing', verdict, started: finished, finished, repos: [], artifacts });
  await writeJsonAtomic(recordPath(config.records_dir, id), record);
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'ci-cd.log'), 'log\n');
  return id;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function remove() {
  const lines = [];
  await removeExpiredArtifacts(config, { now: NOW, log: (line) => lines.push(line) });
  return lines;
}

test('the queue removes the artifacts of a pass record past pass days, and of a fail or error record past fail days', async () => {
  const pass = await job(1, 'pass', config.artifacts_retention_days.pass + 1);
  const failed = await job(2, 'fail', config.artifacts_retention_days.fail + 1);
  const errored = await job(3, 'error', config.artifacts_retention_days.fail);
  assert.deepEqual(await remove(), [
    `job ${pass}: removed its artifacts, 8 days after the job finished`,
    `job ${failed}: removed its artifacts, 31 days after the job finished`,
    `job ${errored}: removed its artifacts, 30 days after the job finished`,
  ]);
  assert.deepEqual(await readdir(config.artifacts_dir), []);
});

test('the queue keeps the artifacts of a record inside its period', async () => {
  const ids = [
    await job(1, 'pass', config.artifacts_retention_days.pass - 1),
    // A failed job is kept for the fail period, which is longer than pass.
    await job(2, 'fail', config.artifacts_retention_days.pass + 1),
    await job(3, 'error', config.artifacts_retention_days.fail - 1),
  ];
  assert.deepEqual(await remove(), []);
  assert.deepEqual((await readdir(config.artifacts_dir)).sort(), ids);
});

test('the queue keeps a directory whose job has no record, and an entry whose name is not a job ID', async () => {
  const orphan = join(config.artifacts_dir, jobId(1));
  const other = join(config.artifacts_dir, 'not-a-job');
  await mkdir(orphan, { recursive: true });
  await mkdir(other);
  assert.deepEqual(await remove(), []);
  assert.ok(await exists(orphan));
  assert.ok(await exists(other));
});

test('the queue removes no record', async () => {
  const ids = [await job(1, 'pass', 100), await job(2, 'fail', 100), await job(3, 'error', 1)];
  await remove();
  for (const id of ids) assert.ok(await exists(recordPath(config.records_dir, id)), id);
});

test('an artifacts directory that does not exist removes nothing', async () => {
  assert.deepEqual(await remove(), []);
});
