// bin/ci queue: the gate queue. `serve` reads the config, then polls every
// `poll_seconds` until SIGINT or SIGTERM; with --once it runs one poll and exits.
// `repro` runs a recorded job again on the machine where it runs, or with
// --vm sends a repro request that the queue runs on a new VM (repro.mjs).
import { setTimeout as delay } from 'node:timers/promises';

import { fail } from '../runner-error.mjs';
import { JOB_ID } from '../schemas.mjs';
import { createAudit } from './audit.mjs';
import { loadQueueConfig } from './config.mjs';
import { createGit } from './git.mjs';
import { prepareJob, runJob } from './job.mjs';
import {
  endedLanding,
  journalPath,
  land,
  readJournals,
  removeJournal,
  waitsForRetest,
  writeJournal,
} from './landing.mjs';
import { createVmPool } from './provider.mjs';
import { loadProvider } from './providers.mjs';
import { hasRecord, publishPending, writeRecord } from './records.mjs';
import { readRecordFile, reproduce, requestRepro } from './repro.mjs';
import { createRequests, queueRef } from './requests.mjs';
import { removeExpiredArtifacts } from './retention.mjs';

// One command per line; each caller indents the first line, and the rest
// carry the same two spaces.
export const QUEUE_USAGE = [
  'bin/ci queue serve --config <path> [--once]',
  'bin/ci queue repro --config <path> [--vm] <record>',
].join('\n  ');

// The time limit of one git command. A fetch of a large repo's history over a
// slow link takes minutes; a git that hangs past this is killed, and the next
// poll tries again.
const GIT_TIMEOUT_MS = 10 * 60_000;

/**
 * `bin/ci queue <argv>`. Resolves to the exit code.
 * @param {string[]} argv the arguments after `queue`
 */
export async function queueCommand(argv) {
  const [command, ...args] = argv;
  if (!command || command === '-h' || command === '--help') {
    console.log(`Usage:\n  ${QUEUE_USAGE}`);
    return 0;
  }
  if (command === 'repro') {
    const options = parseArgs(command, args, { record: true, vm: true });
    const config = await loadQueueConfig(options.config);
    const record = await readRecordFile(options.record);
    const git = createGit({ credentialHelper: config.git.credential_helper, timeoutMs: GIT_TIMEOUT_MS });
    const run = options.vm ? requestRepro : reproduce;
    return run({ config, record, git, log: (line) => console.log(line) });
  }
  if (command !== 'serve') fail(`Unknown queue command: ${command}\n\nUsage:\n  ${QUEUE_USAGE}`);
  const options = parseArgs(command, args, { once: true });
  const config = await loadQueueConfig(options.config);
  const provider = await loadProvider(config.provider);
  const queue = startQueue({ config, provider, once: options.once });
  // An error of the queue reaches the caller through `finished`.
  const stop = () => {
    queue.stop().catch(() => {});
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await queue.finished;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return 0;
}

/**
 * The options of `bin/ci queue <command>`: `--config <path>`, which every
 * command needs, `--once` for `serve`, and `--vm` and the record's path for
 * `repro`.
 * @param {string} command
 * @param {string[]} args
 * @param {{ once?: boolean, vm?: boolean, record?: boolean }} takes
 * @returns {{ config: string, once: boolean, vm: boolean, record: string | undefined }}
 */
function parseArgs(command, args, takes) {
  const options = { config: undefined, once: false, vm: false, record: undefined };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--config') {
      options.config = args[++i];
      if (options.config === undefined || options.config.startsWith('--')) fail('--config requires a value.');
    } else if (arg === '--once' && takes.once) options.once = true;
    else if (arg === '--vm' && takes.vm) options.vm = true;
    else if (takes.record && !arg.startsWith('-') && options.record === undefined) options.record = arg;
    else fail(`Unknown ${arg.startsWith('-') ? 'option' : 'argument'}: ${arg}\n\nUsage:\n  ${QUEUE_USAGE}`);
  }
  if (options.config === undefined) fail(`queue ${command} requires --config.\n\nUsage:\n  ${QUEUE_USAGE}`);
  if (takes.record && options.record === undefined)
    fail(`queue ${command} requires a record.\n\nUsage:\n  ${QUEUE_USAGE}`);
  return options;
}

/**
 * Starts the queue. It sweeps leaked VMs at start and every `sweep_minutes`,
 * and polls every `poll_seconds`. With `once`, it runs one poll and ends.
 * `stop()` ends the polling and destroys the VMs of running jobs; their
 * requests stay, so the next start runs them again.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   provider: import('./provider.mjs').Provider,
 *   once?: boolean,
 *   log?: (line: string) => void,
 * }} options
 * @returns {{ finished: Promise<void>, stop: () => Promise<void> }}
 */
export function startQueue({ config, provider, once = false, log = (line) => console.error(`ci-cd: queue: ${line}`) }) {
  const pool = createVmPool(provider, { log });
  const stopping = new AbortController();
  const git = createGit({ credentialHelper: config.git.credential_helper, timeoutMs: GIT_TIMEOUT_MS });
  const requests = createRequests({ config, git, log });
  const audit = createAudit({ config, git, log });

  /**
   * Writes a finished job's record, publishes it and deletes the job's refs.
   * @param {import('./records.mjs').QueueRecord} record
   * @param {Iterable<string>} repos the repos that hold the job's ref
   */
  async function finish(record, repos) {
    await writeRecord(config, record, { log });
    await requests.deleteRefs(record.job, repos);
  }

  /** @type {Map<string, Promise<void>>} The jobs that run now, by job ID. They have no record yet. */
  const running = new Map();
  /** @type {string | null} The landing job that runs now. Only one runs at a time (D6 item 1). */
  let landing = null;

  /**
   * Runs `work` for the job `id` beside the poll.
   * @param {string} id
   * @param {() => Promise<void>} work
   * @param {{ lands: boolean }} options `lands`: the job is a landing job, and takes the one landing slot.
   */
  function track(id, work, { lands }) {
    if (lands) landing = id;
    const run = (async () => {
      try {
        await work();
      } catch (error) {
        log(`job ${id}: ${error.message}; the next poll runs it again`);
      } finally {
        running.delete(id);
        if (landing === id) landing = null;
      }
    })();
    running.set(id, run);
  }

  /**
   * Removes a landing journal, then deletes the job's refs. The job's record
   * is written before this, so the queue never sees a journaled job without
   * either its journal or its record.
   * @param {import('./records.mjs').QueueRecord} record the job's record or its journal's
   */
  async function dropJournal(record) {
    await removeJournal(config, record.job);
    await requests.deleteRefs(
      record.job,
      record.repos.map(({ name }) => name),
    );
  }

  /**
   * Ends a job that has a landing journal: writes its record, removes the
   * journal, then deletes the refs, in that order.
   * @param {import('./records.mjs').QueueRecord} record
   */
  async function endJournaled(record) {
    await writeRecord(config, record, { log });
    await dropJournal(record);
  }

  /**
   * Lands a landing job that passed: writes its journal, then pushes.
   * @param {import('./records.mjs').QueueRecord} record
   * @param {import('./landing.mjs').LandingStep[]} [earlier] the steps of the journal that waited for this test
   */
  async function landPassed(record, earlier) {
    await continueLanding(await writeJournal(config, record, earlier));
  }

  /**
   * Pushes the journal's pending steps, and acts on how the landing ends
   * (F-197 Design §4, F-203 Design §1): a landed job gets its record, loses
   * its journal and its refs; a refused lease keeps the journal and the refs,
   * and the next poll tests the job again before any other landing; a failed
   * push keeps the journal for the next poll.
   * @param {import('./landing.mjs').Journal} journal
   */
  async function continueLanding(journal) {
    const id = journal.record.job;
    const outcome = await land({ config, git, journal, signal: stopping.signal, log });
    if ('refused' in outcome) {
      log(`job ${id}: ${outcome.refused}; the queue tests the job again on the new main before any other landing`);
    } else if ('held' in outcome) {
      log(`job ${id}: ${outcome.held}; the queue goes on from ${journalPath(config, id)} at the next poll`);
    } else await endJournaled(outcome.record);
  }

  /**
   * Reads every landing journal (F-197 Design §4 item 6, F-203 Design §1). A
   * journal whose job has a record belongs to a queue that stopped before it
   * removed the journal. Any other journal is a landing that has not ended,
   * and holds the landing slot. The queue takes the first one: if it waits for
   * the job's test again, the poll builds the job's candidates on the new main
   * and runs the job; otherwise the queue goes on from its first pending step.
   * @returns {Promise<{ journaled: Set<string>, held: boolean }>}
   *   `journaled`: the job IDs that have a journal; `held`: a landing has not ended.
   */
  async function resumeLandings() {
    const journals = await readJournals(config);
    const pending = [];
    for (const journal of journals) {
      const id = journal.record.job;
      if (running.has(id)) continue;
      if (await hasRecord(config.records_dir, id)) await dropJournal(journal.record);
      else pending.push(journal);
    }
    const [journal] = pending;
    if (journal && landing === null && !stopping.signal.aborted) {
      if (waitsForRetest(journal)) {
        const { job: id, kind, repos } = journal.record;
        await startJob({ id, kind, repos: repos.map(({ name, requested }) => ({ name, requested })) }, journal);
      } else track(journal.record.job, () => continueLanding(journal), { lands: true });
    }
    return { journaled: new Set(journals.map(({ record }) => record.job)), held: pending.length > 0 };
  }

  /**
   * Builds the job's candidates in the poll, then runs the job beside it while
   * the provider has a free VM. A landing job that passes, or that reuses a
   * pass, lands; any other end writes the job's record. For a job that is
   * tested again from its landing journal, the landing starts with the
   * journal's steps, and any other end goes through `endedLanding()`.
   * @param {import('./requests.mjs').QueueJob} job
   * @param {import('./landing.mjs').Journal} [journal] the journal that waits for this test
   */
  async function startJob(job, journal) {
    if (running.size >= provider.maxVms || stopping.signal.aborted) return;
    const lands = job.kind === 'landing';
    const ended = (record) => {
      if (lands && record.verdict === 'pass') return landPassed(record, journal?.steps);
      if (journal) return endJournaled(endedLanding(record, journal));
      return finish(
        record,
        job.repos.map(({ name }) => name),
      );
    };
    let outcome;
    try {
      outcome = await prepareJob({ config, git, job });
    } catch (error) {
      log(`job ${job.id}: ${error.message}; the next poll tries again`);
      return;
    }
    if ('record' in outcome) {
      // A reused pass of a landing job lands its own candidates.
      if (lands && outcome.record.verdict === 'pass') track(job.id, () => ended(outcome.record), { lands });
      else await ended(outcome.record);
      return;
    }
    track(
      job.id,
      async () => {
        const record = await runJob({
          config,
          git,
          pool,
          provider,
          prepared: outcome.prepared,
          stopping: stopping.signal,
          log,
        });
        if (record) await ended(record);
      },
      { lands },
    );
  }

  /**
   * Starts the complete jobs, in job-ID order, while the provider has a free
   * VM. The candidates are built one job at a time, so no two jobs fetch main
   * into the same bare clone at once. Only the oldest landing job may start,
   * and only when no landing runs or has a journal; later landing jobs wait.
   * @param {import('./requests.mjs').QueueJob[]} jobs
   * @param {{ landingHeld: boolean }} state
   */
  async function startJobs(jobs, { landingHeld }) {
    let landingOpen = !landingHeld && landing === null;
    for (const job of jobs) {
      if (job.kind === 'landing') {
        if (!landingOpen) continue;
        landingOpen = false;
      }
      await startJob(job);
    }
  }

  // One poll: publishes the records that wait for it, removes the artifacts
  // whose retention period has passed, goes on from the landing journals (a
  // journal that waits for its job's test again starts that test first, so
  // the job lands before any other landing), audits main and sends an audit
  // request for each commit without a record, reads the requests, rejects the
  // invalid ones, deletes the refs of finished jobs, and starts the complete
  // requests in job-ID order (ULIDs sort by time). The audit runs before the
  // list, so the same poll starts the jobs of its requests.
  async function poll() {
    await publishPending(config, { log });
    await removeExpiredArtifacts(config, { now: Date.now(), log });
    const { journaled, held } = await resumeLandings();
    await audit.run();
    const { requests: listed, unlisted } = await requests.list();
    const jobs = [];
    for (const id of [...listed.keys()].sort()) {
      const holders = listed.get(id);
      if (!JOB_ID.test(id)) {
        // The ID names the record file, so this ref gets no record.
        log(`${queueRef(id)}: the ID is not a ULID; deleting the ref`);
        await requests.deleteRefs(id, holders.keys());
      } else if (running.has(id) || journaled.has(id)) {
        // A running job has no record yet, and its request is still complete.
        // A landing journal keeps the job's refs until the landing ends.
      } else if (await hasRecord(config.records_dir, id)) {
        // A finished job whose refs an earlier delete left.
        await requests.deleteRefs(id, holders.keys());
      } else {
        const outcome = await requests.check(id, holders, unlisted);
        if ('rejected' in outcome) {
          log(`job ${id}: rejected: ${outcome.rejected.error}`);
          await finish(outcome.rejected, holders.keys());
        } else if ('job' in outcome) jobs.push(outcome.job);
      }
    }
    await startJobs(jobs, { landingHeld: held });
  }

  async function serve() {
    await requests.prepare();
    let nextSweep = 0;
    let swept = Promise.resolve();
    while (!stopping.signal.aborted) {
      if (Date.now() >= nextSweep) {
        // The sweep runs beside the poll: a provider call that never ends
        // holds the jobs that need a VM, not the poll. No create starts while
        // the sweep runs.
        swept = pool.sweep();
        nextSweep = Date.now() + config.sweep_minutes * 60_000;
      }
      await poll();
      if (once) {
        await Promise.all([swept, ...running.values()]);
        return;
      }
      try {
        await delay(config.poll_seconds * 1000, undefined, { signal: stopping.signal });
      } catch (error) {
        if (error.name !== 'AbortError') throw error;
      }
    }
  }

  // The stop destroys the VMs at once, without waiting for the loop.
  let poolStopped = null;
  // A stop ends each running job at once, with no record.
  const finished = (async () => {
    await serve();
    await poolStopped;
    await Promise.all(running.values());
  })();
  return {
    finished,
    stop() {
      if (!poolStopped) {
        log('stopping');
        stopping.abort();
        poolStopped = pool.stop();
      }
      return finished;
    },
  };
}
