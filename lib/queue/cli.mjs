// bin/ci queue: the gate queue. `serve` reads the config, then polls every
// `poll_seconds` until SIGINT or SIGTERM; with --once it runs one poll and exits.
import { setTimeout as delay } from 'node:timers/promises';

import { fail } from '../runner-error.mjs';
import { JOB_ID } from '../schemas.mjs';
import { loadQueueConfig } from './config.mjs';
import { createGit } from './git.mjs';
import { prepareJob, runJob } from './job.mjs';
import { createVmPool } from './provider.mjs';
import { loadProvider } from './providers.mjs';
import { hasRecord, publishPending, writeRecord } from './records.mjs';
import { createRequests } from './requests.mjs';

export const QUEUE_USAGE = 'bin/ci queue serve --config <path> [--once]';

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
  if (command !== 'serve') fail(`Unknown queue command: ${command}\n\nUsage:\n  ${QUEUE_USAGE}`);
  const options = parseServeArgs(args);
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

function parseServeArgs(args) {
  const options = { config: undefined, once: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--config') {
      options.config = args[++i];
      if (options.config === undefined || options.config.startsWith('--')) fail('--config requires a value.');
    } else if (arg === '--once') options.once = true;
    else fail(`Unknown option: ${arg}\n\nUsage:\n  ${QUEUE_USAGE}`);
  }
  if (options.config === undefined) fail(`queue serve requires --config.\n\nUsage:\n  ${QUEUE_USAGE}`);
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

  /**
   * Starts the complete test-only jobs, in job-ID order, while the provider
   * has a free VM. The candidates are built one job at a time, so no two jobs
   * fetch main into the same bare clone at once.
   * @param {import('./requests.mjs').QueueJob[]} jobs
   */
  async function startJobs(jobs) {
    for (const job of jobs) {
      const repos = job.repos.map(({ name }) => name);
      // S-1923 lands the landing jobs.
      if (job.kind !== 'test-only') {
        log(`job ${job.id}: ${job.kind} request complete in ${repos.join(', ')}`);
        continue;
      }
      if (running.size >= provider.maxVms || stopping.signal.aborted) continue;
      let outcome;
      try {
        outcome = await prepareJob({ config, git, job });
      } catch (error) {
        log(`job ${job.id}: ${error.message}; the next poll tries again`);
        continue;
      }
      if ('record' in outcome) {
        await finish(outcome.record, repos);
        continue;
      }
      const run = (async () => {
        try {
          const record = await runJob({
            config,
            git,
            pool,
            provider,
            prepared: outcome.prepared,
            stopping: stopping.signal,
            log,
          });
          if (record) await finish(record, repos);
        } catch (error) {
          log(`job ${job.id}: ${error.message}; the next poll runs it again`);
        } finally {
          running.delete(job.id);
        }
      })();
      running.set(job.id, run);
    }
  }

  // One poll: publishes the records that wait for it, reads the requests,
  // rejects the invalid ones, deletes the refs of finished jobs, and starts
  // the complete requests in job-ID order (ULIDs sort by time).
  async function poll() {
    await publishPending(config, { log });
    const { requests: listed, unlisted } = await requests.list();
    const jobs = [];
    for (const id of [...listed.keys()].sort()) {
      const holders = listed.get(id);
      if (!JOB_ID.test(id)) {
        // The ID names the record file, so this ref gets no record.
        log(`refs/queue/${id}: the ID is not a ULID; deleting the ref`);
        await requests.deleteRefs(id, holders.keys());
      } else if (running.has(id)) {
        // A running job has no record yet, and its request is still complete.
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
    await startJobs(jobs);
  }

  async function serve() {
    await requests.prepare();
    let nextSweep = 0;
    while (!stopping.signal.aborted) {
      if (Date.now() >= nextSweep) {
        await pool.sweep();
        nextSweep = Date.now() + config.sweep_minutes * 60_000;
      }
      await poll();
      if (once) {
        await Promise.all(running.values());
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
