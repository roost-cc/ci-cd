// Queue requests (F-197 Decision A1). A request is one ref, refs/queue/<job-id>,
// in each repo of its set. The ref points to an annotated tag: its target is the
// commit to test, and its message is the request as JSON, the same in every
// repo: { "kind": "test-only" | "landing" | "audit" | "repro", "repos": [...] },
// and for a repro request, "reproduces": "<job-id>". The queue holds a request
// until it has seen the ref in every repo that `repos` names. The queue's own
// audit and the repro command send requests too (sendRequest).
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { validateQueueRequest } from '../schemas.mjs';
import { IDENTITY } from './candidates.mjs';
import { inClone } from './git.mjs';
import { rejectedRecord } from './records.mjs';

const PREFIX = 'refs/queue/';

// Crockford's base 32, the alphabet of a ULID.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The ref of the request `id` in each repo of its set.
 * @param {string} id
 */
export function queueRef(id) {
  return `${PREFIX}${id}`;
}

/**
 * A new job ID: a ULID (https://github.com/ulid/spec) in its canonical form,
 * the time in milliseconds in 10 characters, then 80 random bits in 16. IDs
 * made in later milliseconds sort after it.
 * @returns {string}
 */
export function newJobId() {
  let time = '';
  for (let rest = Date.now(), i = 0; i < 10; i += 1, rest = Math.floor(rest / 32)) time = CROCKFORD[rest % 32] + time;
  let bits = BigInt(`0x${randomBytes(10).toString('hex')}`);
  let random = '';
  for (let i = 0; i < 16; i += 1, bits >>= 5n) random = CROCKFORD[Number(bits & 31n)] + random;
  return time + random;
}

/**
 * Sends the request `request` as the job `id` to the repo `name`: makes an
 * annotated tag on `commit` in the repo's bare clone, with the request as its
 * message, pushes it to refs/queue/<id>, and deletes the local tag.
 * @param {{
 *   git: import('./git.mjs').QueueGit,
 *   config: import('./config.mjs').QueueConfig,
 *   name: string,
 *   id: string,
 *   commit: string,
 *   request: QueueRequest,
 * }} options
 * @throws when the tag or the push fails.
 */
export async function sendRequest({ git, config, name, id, commit, request }) {
  const clone = clonePath(config, name);
  const run = inClone(git, clone, name);
  const tag = `request/${id}`;
  await run([...IDENTITY, 'tag', '-a', '-m', JSON.stringify(request), tag, commit]);
  try {
    await run(['push', '--quiet', config.repos[name].url, `refs/tags/${tag}:${queueRef(id)}`], { remote: true });
  } finally {
    // A tag left behind names a request already sent, and harms nothing.
    await git(['tag', '-d', tag], { cwd: clone });
  }
}

/**
 * A request's kind: schema/ci-cd-queue-request.schema.json `properties.kind`.
 * @typedef {'test-only' | 'landing' | 'audit' | 'repro'} QueueKind
 */

/**
 * A request: a tag's message, schema/ci-cd-queue-request.schema.json.
 * @typedef {{ kind: QueueKind, repos: string[], reproduces?: string }} QueueRequest
 */

/**
 * A complete request: the job it becomes. `reproduces`: for a repro job only,
 * the job it runs again.
 * @typedef {{ id: string, kind: QueueKind, repos: { name: string, requested: string }[], reproduces?: string }} QueueJob
 */

/**
 * One repo's copy of a request, as the queue read it.
 * @typedef {object} RequestCopy
 * @property {string} repo
 * @property {boolean} [unread]  git could not fetch the ref; the next poll reads it again.
 * @property {string | null} requested  The commit the ref names; null when it names none.
 * @property {QueueRequest | null} request  The parsed message, when it is a request.
 * @property {string | null} error  Why the copy is not valid; null when it is.
 */

/**
 * The bare clone of the repo `repo`, where the queue fetches what it reads and
 * builds the candidates.
 * @param {import('./config.mjs').QueueConfig} config
 * @param {string} repo
 */
export function clonePath(config, repo) {
  return join(config.work_dir, 'repos', `${repo}.git`);
}

/**
 * The queue's requests.
 * @param {{
 *   config: import('./config.mjs').QueueConfig,
 *   git: import('./git.mjs').QueueGit,
 *   log: (line: string) => void,
 * }} options
 */
export function createRequests({ config, git, log }) {
  const repoNames = Object.keys(config.repos);
  /** @type {Map<string, Date>} When the queue first saw each request, by job ID. A restart starts the clock again. */
  const firstSeen = new Map();
  /** @type {Map<string, { object: string, copy: RequestCopy }>} The copies read, by `<repo> <job-id>`, with the object the ref named. */
  const copies = new Map();

  const cloneOf = (repo) => clonePath(config, repo);

  /** Makes the bare clone of each repo, where the queue fetches what it reads. */
  async function prepare() {
    for (const repo of repoNames) {
      const result = await git(['init', '--bare', '--quiet', cloneOf(repo)]);
      if (!result.ok) throw new Error(`could not make the bare clone of ${repo}: ${result.stderr}`);
    }
  }

  /**
   * Lists the refs/queue/* refs of every repo, with `git ls-remote`. Forgets
   * the requests whose refs are gone.
   * @returns {Promise<{ requests: Map<string, Map<string, string>>, unlisted: Set<string> }>}
   *   `requests`: by job ID, the repos that hold its ref and the object each
   *   ref names. `unlisted`: the repos whose refs git could not list.
   */
  async function list() {
    /** @type {Map<string, Map<string, string>>} */
    const requests = new Map();
    const unlisted = new Set();
    for (const repo of repoNames) {
      const result = await git(['ls-remote', config.repos[repo].url, `${PREFIX}*`], { remote: true });
      if (!result.ok) {
        unlisted.add(repo);
        log(`could not list the queue refs of ${repo}; the next poll tries again: ${result.stderr}`);
        continue;
      }
      // git's documented output: `<object> TAB <ref>`, and a `<ref>^{}` line
      // for the object an annotated tag points to.
      for (const line of result.stdout.split('\n')) {
        const [object, ref] = line.split('\t');
        // ls-remote's pattern also matches a ref that only ends in refs/queue/<x>.
        if (!ref?.startsWith(PREFIX) || ref.endsWith('^{}')) continue;
        const id = ref.slice(PREFIX.length);
        if (!requests.has(id)) requests.set(id, new Map());
        requests.get(id).set(repo, object);
      }
    }
    for (const id of firstSeen.keys()) if (!requests.has(id)) firstSeen.delete(id);
    for (const key of copies.keys()) {
      const [repo, id] = key.split(' ');
      if (!unlisted.has(repo) && !requests.get(id)?.has(repo)) copies.delete(key);
    }
    return { requests, unlisted };
  }

  /**
   * Reads and checks the request `id`, whose refs `holders` names.
   * @param {string} id a job ID
   * @param {Map<string, string>} holders the repos that hold the ref, and the object each ref names
   * @param {Set<string>} unlisted the repos whose refs git could not list at this poll
   * @param {Date} [now]
   * @returns {Promise<{ job: QueueJob } | { rejected: import('./records.mjs').QueueRecord } | { held: true }>}
   */
  async function check(id, holders, unlisted, now = new Date()) {
    if (!firstSeen.has(id)) firstSeen.set(id, now);
    const read = [];
    for (const repo of repoNames) if (holders.has(repo)) read.push(await readCopy(repo, id, holders.get(repo)));
    if (read.some((copy) => copy.unread)) return { held: true };

    let reason = read
      .filter((copy) => copy.error)
      .map((copy) => `${copy.repo}: ${copy.error}`)
      .join('; ');
    if (!reason) {
      const other = read.find((copy) => !isDeepStrictEqual(copy.request, read[0].request));
      if (other) reason = `the copies of the request differ: ${read[0].repo} and ${other.repo}`;
    }
    if (!reason) {
      const { kind, repos, reproduces } = read[0].request;
      const missing = repos.filter((repo) => !holders.has(repo));
      if (missing.length === 0) {
        return {
          job: {
            id,
            kind,
            repos: repos.map((name) => ({ name, requested: read.find((copy) => copy.repo === name).requested })),
            ...(reproduces && { reproduces }),
          },
        };
      }
      const waited = now.getTime() - firstSeen.get(id).getTime();
      if (missing.some((repo) => unlisted.has(repo)) || waited < config.request_timeout_minutes * 60_000) {
        return { held: true };
      }
      reason = `the request is not in ${missing.join(', ')} after ${config.request_timeout_minutes} minutes`;
    }
    // The kind that every copy that parsed names, if they agree.
    const kinds = new Set(read.filter((copy) => copy.request).map((copy) => copy.request.kind));
    return {
      rejected: rejectedRecord({
        job: id,
        kind: kinds.size === 1 ? [...kinds][0] : null,
        error: reason,
        started: firstSeen.get(id),
        finished: now,
        repos: read.map((copy) => ({ name: copy.repo, requested: copy.requested })),
      }),
    };
  }

  // A copy is read again only when its ref names another object.
  async function readCopy(repo, id, object) {
    const key = `${repo} ${id}`;
    const known = copies.get(key);
    if (known?.object === object) return known.copy;
    const copy = await fetchCopy(repo, id, object);
    if (!copy.unread) copies.set(key, { object, copy });
    return copy;
  }

  /**
   * Fetches the ref into the repo's bare clone and checks it. The copy is
   * unread when the fetched ref is not `object`, the object that list() saw:
   * the ref changed in between, and the next poll reads it again.
   * @returns {Promise<RequestCopy>}
   */
  async function fetchCopy(repo, id, object) {
    const cwd = cloneOf(repo);
    const ref = queueRef(id);
    // A git command that fails is not a fact about the request: the copy is
    // unread, and the next poll reads it again.
    /** @returns {RequestCopy} */
    const unread = (what, result) => {
      log(`could not ${what} ${ref} of ${repo}; the next poll tries again: ${result.stderr}`);
      return { repo, unread: true, requested: null, request: null, error: null };
    };
    const fetched = await git(['fetch', '--quiet', '--no-tags', config.repos[repo].url, `+${ref}:${ref}`], {
      cwd,
      remote: true,
    });
    if (!fetched.ok) return unread('fetch', fetched);
    const local = await git(['rev-parse', '--verify', '--quiet', ref], { cwd });
    if (!local.ok) return unread('read', local);
    if (local.stdout !== object) {
      return unread('read the listed object of', { stderr: `the ref names ${local.stdout} now, not ${object}` });
    }
    // With --verify --quiet, exit 1 means the ref names no commit.
    const commit = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd });
    if (!commit.ok && commit.code !== 1) return unread('read the commit of', commit);
    /** @returns {RequestCopy} */
    const copy = (error, request = null) => ({ repo, requested: commit.ok ? commit.stdout : null, request, error });
    const type = await git(['cat-file', '-t', ref], { cwd });
    if (!type.ok) return unread('read the object type of', type);
    if (type.stdout !== 'tag') return copy(`${ref} is a ${type.stdout}, not an annotated tag`);
    if (!commit.ok) return copy(`the tag at ${ref} does not point to a commit`);
    const message = await git(['for-each-ref', '--format=%(contents)', ref], { cwd });
    if (!message.ok) return unread('read the message of', message);
    let request;
    try {
      request = JSON.parse(message.stdout);
    } catch (error) {
      return copy(`the tag's message is not JSON: ${error.message}`);
    }
    const errors = await validateQueueRequest(request);
    if (errors.length > 0) return copy(`the tag's message is not a queue request: ${errors.join('; ')}`);
    const unknown = request.repos.filter((name) => !Object.hasOwn(config.repos, name));
    if (unknown.length > 0)
      return copy(`the request names repos the queue does not serve: ${unknown.join(', ')}`, request);
    if (!request.repos.includes(repo)) return copy(`the request does not name ${repo}, where it was found`, request);
    return copy(null, request);
  }

  /**
   * Deletes the ref of the job `id` in each of `repos`. A delete that fails is
   * logged; the next poll sees the ref again and tries again.
   * @param {string} id
   * @param {Iterable<string>} repos
   */
  async function deleteRefs(id, repos) {
    for (const repo of repos) {
      const result = await git(['push', '--quiet', config.repos[repo].url, '--delete', queueRef(id)], {
        cwd: cloneOf(repo),
        remote: true,
      });
      if (!result.ok) log(`could not delete ${queueRef(id)} in ${repo}; the next poll tries again: ${result.stderr}`);
    }
  }

  return { prepare, list, check, deleteRefs };
}
