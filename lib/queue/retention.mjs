// Retention (F-203 Design §3): the queue removes `<artifacts_dir>/<job-id>`
// once `artifacts_retention_days.<pass|fail>` days have passed since the job's
// record says it finished. It keeps every record. A directory whose job has no
// record belongs to a job that runs or will run again, and stays.
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { JOB_ID } from '../schemas.mjs';
import { readRecord } from './records.mjs';

const DAY_MS = 86_400_000;

/**
 * Removes the artifacts of every job whose retention period has passed.
 * `pass` days apply to a record with verdict `pass`, `fail` days to every
 * other verdict.
 * @param {import('./config.mjs').QueueConfig} config
 * @param {{ now: number, log: (line: string) => void }} options `now`: the time, in ms since the epoch
 */
export async function removeExpiredArtifacts(config, { now, log }) {
  let names;
  try {
    names = await readdir(config.artifacts_dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const id of names.filter((name) => JOB_ID.test(name)).sort()) {
    const record = await readRecord(config.records_dir, id);
    if (!record) continue;
    const days = config.artifacts_retention_days[record.verdict === 'pass' ? 'pass' : 'fail'];
    const finished = Date.parse(record.finished);
    if (finished + days * DAY_MS > now) continue;
    await rm(join(config.artifacts_dir, id), { recursive: true, force: true });
    log(`job ${id}: removed its artifacts, ${Math.floor((now - finished) / DAY_MS)} days after the job finished`);
  }
}
