// The audit (F-203 Design §2, S-1924): a commit can reach main without the
// queue, for example with a push with --no-verify. At each poll the audit
// lists the commits that reached each repo's main since the last poll, and
// sends an `audit` request for each commit that no record covers. The queue
// runs it as any request: it tests the commit as it is, and lands nothing.
// <work_dir>/audit/<repo>.json, { "main": "<commit>" }, holds the main the
// audit last listed.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { COMMIT_ID } from '../schemas.mjs';
import { fetchMain } from './candidates.mjs';
import { inClone } from './git.mjs';
import { readJournals } from './landing.mjs';
import { readRecords, writeJsonAtomic } from './records.mjs';
import { clonePath, newJobId, sendRequest } from './requests.mjs';

/**
 * The file that holds the main the audit last listed for the repo `repo`.
 * @param {import('./config.mjs').QueueConfig} config
 * @param {string} repo
 */
export function auditPath(config, repo) {
  return join(config.work_dir, 'audit', `${repo}.json`);
}

/**
 * The queue's audit of main.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   git: import('./git.mjs').QueueGit,
 *   log: (line: string) => void,
 * }} options
 */
export function createAudit({ config, git, log }) {
  /**
   * Audits each repo's main. A failure in one repo leaves its file as it is,
   * so the next poll lists the same commits again.
   */
  async function run() {
    for (const repo of Object.keys(config.repos)) {
      try {
        await auditRepo(repo);
      } catch (error) {
        // A git error starts with the repo's name.
        log(`audit: ${error.message}; the next poll tries again`);
      }
    }
  }

  async function auditRepo(repo) {
    const clone = clonePath(config, repo);
    const main = await fetchMain({ git, clone, url: config.repos[repo].url, name: repo });
    const path = auditPath(config, repo);
    const last = await readLast(path, repo);
    if (last === null) {
      // The first start audits nothing: the history from before the queue is not its.
      await writeJsonAtomic(path, { main });
      log(`audit: ${repo}: starts at ${main}`);
      return;
    }
    if (last === main) return;
    // With --verify --quiet, exit 1 means the clone has no such commit: main
    // was rewritten, and its old tip is gone.
    const known = await git(['rev-parse', '--verify', '--quiet', `${last}^{commit}`], { cwd: clone });
    if (!known.ok && known.code === 1) {
      log(`audit: ${repo}: cannot read ${last}; the audit starts again at ${main}`);
      await writeJsonAtomic(path, { main });
      return;
    }
    const inRepo = inClone(git, clone, repo);
    const listed = await inRepo(['rev-list', '--reverse', `${last}..${main}`]);
    const commits = listed.split('\n').filter(Boolean);
    const covered = await coveredCommits(repo, inRepo, new Set(commits));
    for (const commit of commits) {
      if (covered.has(commit)) continue;
      const id = newJobId();
      await sendRequest({ git, config, name: repo, id, commit, request: { kind: 'audit', repos: [repo] } });
      log(`audit: ${repo} ${commit} has no record; queued job ${id}`);
    }
    await writeJsonAtomic(path, { main });
  }

  /**
   * The commits of `listed` that a record covers (S-1924 Decision 1): a
   * landing step of the repo brought them in, or a record with verdict `pass`
   * or `fail` names them as the repo's candidate. The journals are read before
   * the records: a landing writes its record before it removes its journal,
   * so a landing that ends between the two reads is still seen.
   * @param {string} repo
   * @param {(args: string[]) => Promise<string>} inRepo git in the repo's bare clone
   * @param {Set<string>} listed
   */
  async function coveredCommits(repo, inRepo, listed) {
    const journals = await readJournals(config);
    const records = await readRecords(config.records_dir);
    const steps = [
      ...journals.flatMap(({ steps }) => steps),
      ...records.flatMap(({ landing }) => landing?.steps ?? []),
    ];
    const covered = new Set();
    // A step whose commit is not in the list covers nothing in it: the commit
    // and its ancestors are already under the main the audit last listed.
    for (const step of steps.filter((step) => step.repo === repo && listed.has(step.new))) {
      const brought = await inRepo(['rev-list', `${step.old_main}..${step.new}`]);
      for (const commit of brought.split('\n')) if (commit) covered.add(commit);
    }
    // A rejected or errored job tested nothing.
    for (const record of records.filter(({ verdict }) => verdict === 'pass' || verdict === 'fail')) {
      for (const { name, candidate } of record.repos) if (name === repo && candidate) covered.add(candidate);
    }
    return covered;
  }

  return { run };
}

// The main the audit last listed, or null before its first start. A file that
// is not JSON or holds no commit ID in `main` throws: the audit then lists no
// commit, keeps the file, and marks no commit as audited.
async function readLast(path, repo) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let main;
  try {
    main = JSON.parse(text)?.main;
  } catch {
    // Not JSON: the check below names the file.
  }
  if (typeof main !== 'string' || !COMMIT_ID.test(main)) {
    throw new Error(`${repo}: ${path} holds no commit ID in "main"; correct or remove the file`);
  }
  return main;
}
