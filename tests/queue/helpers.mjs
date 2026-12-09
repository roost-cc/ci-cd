// Local git remotes for the queue's tests: bare repos in a temporary directory,
// reached by file:// URLs, and a client that pushes queue requests to them.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startQueue } from '../../lib/queue/cli.mjs';
import { createFakeProvider } from './fake-provider.mjs';

const EXAMPLE = JSON.parse(await readFile(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
const PUBLISH = fileURLToPath(new URL('./fixtures/publish-record.sh', import.meta.url));
const AUTHOR = ['-c', 'user.name=t', '-c', 'user.email=t@t'];

/** Runs git and returns its stdout, trimmed; throws when git fails. */
export function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** The job ID number `n`: a ULID, so that IDs sort in the order of `n`. */
export function jobId(n) {
  return `01JF${String(n).padStart(22, '0')}`;
}

/**
 * A queue's setting: one bare remote per name, each with a `main`, and a
 * config that serves them, keeps its state in the temporary directory and
 * publishes with fixtures/publish-record.sh into `publishDir`.
 * @param {string[]} names
 */
export async function createRemotes(names) {
  const dir = await mkdtemp(join(tmpdir(), 'ci-cd-queue-'));
  const repos = {};
  for (const name of names) {
    git(['init', '-q', '--bare', '-b', 'main', remotePath(dir, name)]);
    const work = join(dir, 'clients', name);
    git(['init', '-q', '-b', 'main', work]);
    git([...AUTHOR, 'commit', '-q', '--allow-empty', '-m', 'init'], work);
    git(['push', '-q', remotePath(dir, name), 'main'], work);
    repos[name] = { url: pathToFileURL(remotePath(dir, name)).href };
  }
  const publishDir = join(dir, 'published');
  await mkdir(publishDir);
  /** @type {import('../../lib/queue/config.mjs').QueueConfig} */
  const config = {
    ...structuredClone(EXAMPLE),
    repos,
    work_dir: join(dir, 'queue', 'work'),
    records_dir: join(dir, 'queue', 'records'),
    artifacts_dir: join(dir, 'queue', 'artifacts'),
    publish_command: [PUBLISH, publishDir],
  };

  return {
    dir,
    config,
    publishDir,
    /** The path of the bare remote `name`. */
    remote: (name) => remotePath(dir, name),
    /**
     * Pushes a new commit of `name`, and a queue request for it to
     * refs/queue/<id>: an annotated tag whose message is `message` (JSON when
     * it is not a string), or with `plain`, the commit itself.
     * @returns {string} the commit
     */
    pushRequest(name, id, message, { plain = false } = {}) {
      const work = join(dir, 'clients', name);
      git([...AUTHOR, 'commit', '-q', '--allow-empty', '-m', `change for ${id}`], work);
      if (plain) {
        git(['push', '-q', remotePath(dir, name), `HEAD:refs/queue/${id}`], work);
      } else {
        const text = typeof message === 'string' ? message : JSON.stringify(message);
        git([...AUTHOR, 'tag', '-f', '-a', '-m', text, 'request'], work);
        git(['push', '-q', remotePath(dir, name), `refs/tags/request:refs/queue/${id}`], work);
      }
      return git(['rev-parse', 'HEAD'], work);
    },
    /** The job IDs of the remote's refs/queue/* refs. */
    queueRefs(name) {
      const out = git(['ls-remote', remotePath(dir, name), 'refs/queue/*']);
      return out
        .split('\n')
        .filter((line) => line && !line.endsWith('^{}'))
        .map((line) => line.split('\trefs/queue/')[1]);
    },
    /** The record of the job `id`, or null. */
    async record(id) {
      try {
        return JSON.parse(await readFile(join(config.records_dir, `${id}.json`), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    /** The files of the records directory. */
    async recordFiles() {
      try {
        return (await readdir(config.records_dir)).sort();
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    /** Runs one poll of a queue on this config; resolves to its log lines. */
    async pollOnce(overrides = {}) {
      const lines = [];
      const queue = startQueue({
        config: { ...config, ...overrides },
        provider: createFakeProvider(),
        once: true,
        log: (line) => lines.push(line),
      });
      await queue.finished;
      return lines;
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function remotePath(dir, name) {
  return join(dir, 'remotes', `${name}.git`);
}
