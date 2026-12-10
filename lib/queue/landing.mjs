// Landing (F-197 Design §4): a landing job that passed moves each repo's main
// to its candidate, one repo at a time, in `repos` order, with
// --force-with-lease against the main that the job tested. A journal,
// <work_dir>/journal/<job-id>.json, holds the steps, so a landing that a stop
// or a failed push ends goes on from its first pending step later.
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { writeJsonAtomic } from './records.mjs';
import { clonePath } from './requests.mjs';

/**
 * One repo's step of a landing.
 * @typedef {{ repo: string, old_main: string, new: string, state: 'pending' | 'pushed' }} LandingStep
 */

/**
 * A landing journal: the job's record before the landing, and one step per repo.
 * @typedef {{ record: import('./records.mjs').QueueRecord, steps: LandingStep[] }} Journal
 */

/**
 * @param {import('./config.mjs').QueueConfig} config
 * @param {string} jobId
 */
export function journalPath(config, jobId) {
  return join(config.work_dir, 'journal', `${jobId}.json`);
}

/**
 * Every landing journal, in job-ID order. A journal removed between the list
 * and its read is left out.
 * @param {import('./config.mjs').QueueConfig} config
 * @returns {Promise<Journal[]>}
 */
export async function readJournals(config) {
  const dir = join(config.work_dir, 'journal');
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const journals = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    let text;
    try {
      text = await readFile(join(dir, name), 'utf8');
    } catch (error) {
      // A landing that runs beside the poll removed it after the list: it ended.
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    journals.push(JSON.parse(text));
  }
  return journals;
}

/**
 * Writes the journal of a landing job that passed, before its first push. Each
 * repo's step moves main from the main the job tested to the job's candidate.
 * @param {import('./config.mjs').QueueConfig} config
 * @param {import('./records.mjs').QueueRecord} record the job's passing record
 * @returns {Promise<Journal>}
 */
export async function writeJournal(config, record) {
  const journal = {
    record,
    steps: record.repos.map(({ name, base, candidate }) => ({
      repo: name,
      old_main: base,
      new: candidate,
      state: 'pending',
    })),
  };
  await writeJsonAtomic(journalPath(config, record.job), journal);
  return journal;
}

/**
 * @param {import('./config.mjs').QueueConfig} config
 * @param {string} jobId
 */
export function removeJournal(config, jobId) {
  return rm(journalPath(config, jobId), { force: true });
}

/**
 * Pushes each pending step of the journal, in order, and rewrites the journal
 * after each step. Resolves to how the landing ended:
 * - `record`: every step is pushed (`landing.state` `landed`), or a lease
 *   refused a push after an earlier step was pushed (`stopped`, with `reason`).
 * - `retest`: a lease refused the first push, so nothing landed.
 * - `held`: a push failed `push.attempts` times, or the queue is stopping; the
 *   journal stays as it is.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   git: import('./git.mjs').QueueGit,
 *   journal: Journal,
 *   signal: AbortSignal,
 *   log: (line: string) => void,
 * }} options
 * @returns {Promise<{ record: import('./records.mjs').QueueRecord, reason?: string } | { retest: string } | { held: string }>}
 */
export async function land({ config, git, journal, signal, log }) {
  const id = journal.record.job;
  for (const step of journal.steps) {
    if (step.state === 'pushed') continue;
    // The pending steps stay in the journal for the next start.
    if (signal.aborted) return { held: `${step.repo}: the queue is stopping` };
    const outcome = await pushStep({ config, git, step, signal, log: (line) => log(`job ${id}: ${line}`) });
    if ('refused' in outcome) {
      const reason = `${step.repo}: the lease refused the push: main moved since the job tested it`;
      if (!journal.steps.some(({ state }) => state === 'pushed')) return { retest: reason };
      return { record: landingRecord(journal, 'stopped'), reason };
    }
    if ('failed' in outcome) return { held: `${step.repo}: ${outcome.failed}` };
    step.state = 'pushed';
    await writeJsonAtomic(journalPath(config, id), journal);
    log(`job ${id}: ${step.repo}: main is now ${step.new}`);
  }
  return { record: landingRecord(journal, 'landed') };
}

function landingRecord(journal, state) {
  return {
    ...journal.record,
    finished: new Date().toISOString(),
    landing: { state, steps: structuredClone(journal.steps) },
  };
}

/**
 * Moves one repo's main to the step's commit. Before each attempt it checks
 * whether the remote main already is that commit, which covers a push that
 * landed just before a stop. A refused lease ends the step at once; any other
 * failure is transient, and the queue tries again, `push.attempts` times,
 * `push.backoff_seconds` apart.
 * @returns {Promise<{ pushed: true } | { refused: true } | { failed: string }>}
 */
async function pushStep({ config, git, step, signal, log }) {
  const { url } = config.repos[step.repo];
  const remote = { cwd: clonePath(config, step.repo), remote: true };
  const { attempts, backoff_seconds: backoff } = config.push;
  let outcome;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      try {
        await delay(backoff * 1000, undefined, { signal });
      } catch (error) {
        if (error.name !== 'AbortError') throw error;
        return { failed: `the queue is stopping; the last attempt: ${outcome.failed}` };
      }
    }
    outcome = await attemptPush({ git, url, remote, step });
    if (!('failed' in outcome)) return outcome;
    log(`${step.repo}: attempt ${attempt} of ${attempts} failed: ${outcome.failed}`);
  }
  return { failed: `the push failed ${attempts} times; the last time: ${outcome.failed}` };
}

/** @returns {Promise<{ pushed: true } | { refused: true } | { failed: string }>} */
async function attemptPush({ git, url, remote, step }) {
  const listed = await git(['ls-remote', url, 'refs/heads/main'], remote);
  if (!listed.ok) return { failed: `git ls-remote failed: ${listed.stderr}` };
  if (listed.stdout.split('\t')[0] === step.new) return { pushed: true };
  const pushed = await git(
    ['push', '--porcelain', `--force-with-lease=refs/heads/main:${step.old_main}`, url, `${step.new}:refs/heads/main`],
    remote,
  );
  if (pushed.ok) return { pushed: true };
  if (refusedLease(pushed.stdout)) return { refused: true };
  return { failed: `git push failed: ${pushed.stderr}` };
}

// git push --porcelain prints one line per ref, `<flag> TAB <from>:<to> TAB
// <summary>`. A lease that main moved past is a `!` line for refs/heads/main
// whose summary says `stale info`.
function refusedLease(porcelain) {
  return porcelain.split('\n').some((line) => {
    const [flag, refs, summary] = line.split('\t');
    return flag === '!' && refs?.endsWith(':refs/heads/main') && summary?.includes('stale info');
  });
}
