// bin/ci queue: the gate queue. `serve` reads the config, then polls every
// `poll_seconds` until SIGINT or SIGTERM; with --once it runs one poll and exits.
import { setTimeout as delay } from 'node:timers/promises';

import { fail } from '../runner-error.mjs';
import { loadQueueConfig } from './config.mjs';
import { createVmPool } from './provider.mjs';
import { loadProvider } from './providers.mjs';

export const QUEUE_USAGE = 'bin/ci queue serve --config <path> [--once]';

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

  // One poll. The queue reads no requests yet, so a poll starts no job.
  async function poll() {}

  async function serve() {
    let nextSweep = 0;
    while (!stopping.signal.aborted) {
      if (Date.now() >= nextSweep) {
        await pool.sweep();
        nextSweep = Date.now() + config.sweep_minutes * 60_000;
      }
      await poll();
      if (once) return;
      try {
        await delay(config.poll_seconds * 1000, undefined, { signal: stopping.signal });
      } catch (error) {
        if (error.name !== 'AbortError') throw error;
      }
    }
  }

  // The stop destroys the VMs at once, without waiting for the loop.
  let poolStopped = null;
  const finished = (async () => {
    await serve();
    await poolStopped;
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
