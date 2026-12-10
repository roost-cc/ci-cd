// Local git remotes for the queue's tests: bare repos in a temporary directory,
// reached by file:// URLs, and a client that pushes queue requests to them.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// The audit's line at a queue's first start, one per repo.
const AUDIT_START = /^audit: [^ ]+: starts at [0-9a-f]{40}$/;

/** The log lines of a poll, without the audit's first-start lines. */
export function withoutAuditStarts(lines) {
  return lines.filter((line) => !AUDIT_START.test(line));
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
    pushRequest(name, id, message, { plain = false, files = {} } = {}) {
      const work = join(dir, 'clients', name);
      commitFiles(work, files, `change for ${id}`);
      if (plain) {
        git(['push', '-q', remotePath(dir, name), `HEAD:refs/queue/${id}`], work);
      } else {
        const text = typeof message === 'string' ? message : JSON.stringify(message);
        git([...AUTHOR, 'tag', '-f', '-a', '-m', text, 'request'], work);
        git(['push', '-q', remotePath(dir, name), `refs/tags/request:refs/queue/${id}`], work);
      }
      return git(['rev-parse', 'HEAD'], work);
    },
    /**
     * Pushes a new commit to the remote's main from a second clone, with
     * `files` (path → text) written in it, as another change that landed.
     * @returns {string} the commit
     */
    advanceMain(name, files = {}) {
      const other = join(dir, 'others', name);
      rmSync(other, { recursive: true, force: true });
      git(['clone', '-q', remotePath(dir, name), other]);
      commitFiles(other, files, 'another change');
      git(['push', '-q', 'origin', 'main'], other);
      return git(['rev-parse', 'HEAD'], other);
    },
    /**
     * Puts a pre-receive hook in the remote `name`. For each push that updates
     * main, the hook adds an entry to its log: the text of the file `show`
     * then, or an empty entry when `show` is null or the file is gone. It
     * refuses the first `refuse` of those pushes.
     * @returns {() => string[]} reads the log's entries, one per push to main
     */
    hookMain(name, { refuse = 0, show = null } = {}) {
      const hooks = join(remotePath(dir, name), 'hooks');
      const log = join(hooks, 'main-pushes.log');
      const count = join(hooks, 'refuse');
      writeFileSync(log, '');
      writeFileSync(count, `${refuse}\n`);
      const entry = show ? `cat '${show}' 2>/dev/null; ` : '';
      writeFileSync(
        join(hooks, 'pre-receive'),
        [
          '#!/bin/sh',
          'while read old new ref; do',
          '  [ "$ref" = refs/heads/main ] || continue',
          `  { ${entry}printf '\\036'; } >> '${log}'`,
          `  left=$(cat '${count}')`,
          '  if [ "$left" -gt 0 ]; then',
          `    echo $((left - 1)) > '${count}'`,
          '    echo "the test hook refuses this push" >&2',
          '    exit 1',
          '  fi',
          'done',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      return () => readFileSync(log, 'utf8').split('\x1e').slice(0, -1);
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
    /**
     * Runs one poll of a queue on this config, and waits for the jobs it
     * starts; resolves to its log lines.
     */
    async pollOnce(overrides = {}, provider = createFakeProvider()) {
      const lines = [];
      const queue = startQueue({
        config: { ...config, ...overrides },
        provider,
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

// Writes `files` (path → text) in the checkout `work` and commits them.
function commitFiles(work, files, message) {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
  git(['add', '-A'], work);
  git([...AUTHOR, 'commit', '-q', '--allow-empty', '-m', message], work);
}
