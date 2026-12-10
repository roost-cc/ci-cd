import assert from 'node:assert/strict';
import { chmod, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createGit } from '../../lib/queue/git.mjs';
import { clonePath, createRequests, newJobId, sendRequest } from '../../lib/queue/requests.mjs';
import { JOB_ID, validateQueueRecord } from '../../lib/schemas.mjs';
import { createRemotes, git, jobId, withoutAuditStarts } from './helpers.mjs';

const BOTH = { kind: 'test-only', repos: ['alpha', 'beta'] };

let setup;
beforeEach(async () => {
  setup = await createRemotes(['alpha', 'beta']);
});
afterEach(() => setup.cleanup());

/** A request reader on the setting's config, with its bare clones made. */
async function reader(lines = []) {
  const requests = createRequests({
    config: setup.config,
    git: createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 }),
    log: (line) => lines.push(line),
  });
  await requests.prepare();
  return requests;
}

/**
 * A request reader whose git fails the first command that `fails` matches, as
 * a read error does: exit 128.
 */
async function failingReader(fails, lines) {
  const real = createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 });
  let failed = false;
  const flaky = async (args, options) => {
    if (!failed && fails(args)) {
      failed = true;
      return { ok: false, code: 128, timedOut: false, stdout: '', stderr: 'fatal: I/O failure' };
    }
    return real(args, options);
  };
  const requests = createRequests({ config: setup.config, git: flaky, log: (line) => lines.push(line) });
  await requests.prepare();
  return requests;
}

// Each git command that reads a request's copy.
const READS = {
  fetch: (args) => args[0] === 'fetch',
  'rev-parse of the ref': (args) => args[0] === 'rev-parse' && !args.at(-1).endsWith('^{commit}'),
  'rev-parse of its commit': (args) => args[0] === 'rev-parse' && args.at(-1).endsWith('^{commit}'),
  'cat-file': (args) => args[0] === 'cat-file',
  'for-each-ref': (args) => args[0] === 'for-each-ref',
};

for (const [failing, fails] of Object.entries(READS)) {
  test(`a failed git ${failing} while reading a request holds it for the next poll, with no record`, async () => {
    const id = jobId(1);
    setup.pushRequest('alpha', id, BOTH);
    setup.pushRequest('beta', id, BOTH);
    const lines = [];
    const requests = await failingReader(fails, lines);
    const { requests: listed, unlisted } = await requests.list();
    assert.deepEqual(await requests.check(id, listed.get(id), unlisted), { held: true });
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      new RegExp(`^could not .* refs/queue/${id} of alpha; the next poll tries again: fatal: I/O failure$`),
    );
    assert.deepEqual(await setup.recordFiles(), []);
    assert.deepEqual(setup.queueRefs('alpha'), [id]);
    // The next read succeeds.
    assert.ok('job' in (await requests.check(id, listed.get(id), unlisted)));
  });
}

test('a ref that changes between the list and the fetch is read again at the next poll', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  setup.pushRequest('beta', id, BOTH);
  const lines = [];
  const requests = await reader(lines);
  const first = await requests.list();
  // The client replaces the request after the queue listed it.
  const replaced = setup.pushRequest('alpha', id, BOTH);
  assert.deepEqual(await requests.check(id, first.requests.get(id), first.unlisted), { held: true });
  assert.match(lines.join('\n'), new RegExp(`could not read the listed object of refs/queue/${id} of alpha`));
  assert.deepEqual(await setup.recordFiles(), []);

  const second = await requests.list();
  const { job } = await requests.check(id, second.requests.get(id), second.unlisted);
  assert.equal(job.repos.find(({ name }) => name === 'alpha').requested, replaced);
});

/** The rejected record of `id`, checked against the schema, and whether its refs are gone. */
async function rejected(id) {
  const record = await setup.record(id);
  assert.ok(record, `job ${id} has a record`);
  assert.deepEqual(await validateQueueRecord(record), []);
  assert.equal(record.verdict, 'rejected');
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(setup.queueRefs('beta'), []);
  // The publish command ran with the record's path.
  assert.deepEqual(JSON.parse(await readFile(join(setup.publishDir, `${id}.json`), 'utf8')), record);
  return record;
}

test("a request in both repos it names becomes one job, with each repo's commit", async () => {
  const id = jobId(1);
  const alpha = setup.pushRequest('alpha', id, BOTH);
  const beta = setup.pushRequest('beta', id, BOTH);
  const requests = await reader();
  const { requests: listed, unlisted } = await requests.list();
  assert.deepEqual([...listed.keys()], [id]);
  assert.deepEqual(await requests.check(id, listed.get(id), unlisted), {
    job: {
      id,
      kind: 'test-only',
      repos: [
        { name: 'alpha', requested: alpha },
        { name: 'beta', requested: beta },
      ],
    },
  });
  // The ref and its tag are in the bare clone.
  const clone = join(setup.config.work_dir, 'repos', 'alpha.git');
  assert.equal(git(['cat-file', '-t', `refs/queue/${id}`], clone), 'tag');

  // The poll runs the job.
  assert.deepEqual(withoutAuditStarts(await setup.pollOnce()), []);
  assert.equal((await setup.record(id)).verdict, 'pass');
});

test('a request seen in only one of its repos makes no job and is held', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  const requests = await reader();
  const { requests: listed, unlisted } = await requests.list();
  assert.deepEqual(await requests.check(id, listed.get(id), unlisted), { held: true });
  assert.deepEqual(withoutAuditStarts(await setup.pollOnce()), []);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.deepEqual(await setup.recordFiles(), []);
});

test('an incomplete request past request_timeout_minutes is rejected, names the missing repo, and loses its ref', async () => {
  const id = jobId(1);
  const commit = setup.pushRequest('alpha', id, BOTH);
  const lines = await setup.pollOnce({ request_timeout_minutes: 0 });
  const record = await rejected(id);
  assert.equal(record.error, 'the request is not in beta after 0 minutes');
  assert.equal(record.kind, 'test-only');
  assert.deepEqual(record.repos, [
    { name: 'alpha', requested: commit, base: null, candidate: null, tree: null, gate: null },
  ]);
  assert.deepEqual(withoutAuditStarts(lines), [`job ${id}: rejected: the request is not in beta after 0 minutes`]);
});

test('the timeout counts from the poll that first saw the request', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  const requests = await reader();
  const { requests: listed, unlisted } = await requests.list();
  const first = new Date('2026-12-08T09:00:00.000Z');
  assert.deepEqual(await requests.check(id, listed.get(id), unlisted, first), { held: true });
  const later = new Date(first.getTime() + setup.config.request_timeout_minutes * 60_000 - 1);
  assert.deepEqual(await requests.check(id, listed.get(id), unlisted, later), { held: true });
  const late = new Date(first.getTime() + setup.config.request_timeout_minutes * 60_000);
  const { rejected: record } = await requests.check(id, listed.get(id), unlisted, late);
  assert.equal(record.started, first.toISOString());
  assert.equal(record.finished, late.toISOString());
  // A repo whose refs git could not list may hold the missing copy.
  assert.deepEqual(await requests.check(id, listed.get(id), new Set(['beta']), late), { held: true });
});

test('a ref that is a plain commit is rejected', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, null, { plain: true });
  setup.pushRequest('beta', id, BOTH);
  await setup.pollOnce();
  const record = await rejected(id);
  assert.equal(record.error, `alpha: refs/queue/${id} is a commit, not an annotated tag`);
  assert.equal(record.kind, 'test-only');
});

test('a tag whose message is not JSON is rejected', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, 'please test this');
  setup.pushRequest('beta', id, BOTH);
  await setup.pollOnce();
  assert.match((await rejected(id)).error, /^alpha: the tag's message is not JSON: Unexpected token/);
});

test('a tag whose message fails the request schema is rejected', async () => {
  const id = jobId(1);
  const wrong = { kind: 'merge', repos: ['alpha', 'beta'] };
  setup.pushRequest('alpha', id, wrong);
  setup.pushRequest('beta', id, wrong);
  await setup.pollOnce();
  const record = await rejected(id);
  assert.equal(
    record.error,
    "alpha: the tag's message is not a queue request: kind: must be one of test-only, landing, audit, repro; beta: the tag's message is not a queue request: kind: must be one of test-only, landing, audit, repro",
  );
  assert.equal(record.kind, null);
});

test('a request that names a repo the queue does not serve is rejected', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, { kind: 'landing', repos: ['alpha', 'gamma'] });
  await setup.pollOnce();
  const record = await rejected(id);
  assert.equal(record.error, 'alpha: the request names repos the queue does not serve: gamma');
  assert.equal(record.kind, 'landing');
});

test('a request that does not name the repo it was found in is rejected', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, { kind: 'test-only', repos: ['beta'] });
  setup.pushRequest('beta', id, { kind: 'test-only', repos: ['beta'] });
  await setup.pollOnce();
  assert.equal((await rejected(id)).error, 'alpha: the request does not name alpha, where it was found');
});

test('copies of a request that differ are rejected', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  setup.pushRequest('beta', id, { ...BOTH, kind: 'landing' });
  await setup.pollOnce();
  const record = await rejected(id);
  assert.equal(record.error, 'the copies of the request differ: alpha and beta');
  assert.equal(record.kind, null);
});

test('a ref whose ID is not a ULID is deleted with no record', async () => {
  setup.pushRequest('alpha', 'not-a-ulid', BOTH);
  const lines = await setup.pollOnce();
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(await setup.recordFiles(), []);
  assert.deepEqual(await readdir(setup.publishDir), []);
  assert.deepEqual(withoutAuditStarts(lines), ['refs/queue/not-a-ulid: the ID is not a ULID; deleting the ref']);
});

test('a ref whose delete fails is deleted again at the next poll, with no second record', async () => {
  const id = jobId(1);
  setup.pushRequest('beta', id, BOTH);
  setup.pushRequest('alpha', id, 'not json');
  // From here, the remote refuses the first push it gets, then takes every later one.
  const hook = join(setup.remote('alpha'), 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\nif [ ! -e refused ]; then : >refused; echo "refusing this once" >&2; exit 1; fi\n');
  await chmod(hook, 0o755);

  const lines = await setup.pollOnce();
  assert.match(
    lines.join('\n'),
    new RegExp(`could not delete refs/queue/${id} in alpha; the next poll tries again: .*refusing this once`, 's'),
  );
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.deepEqual(setup.queueRefs('beta'), []);
  const record = await setup.record(id);
  assert.equal(record.verdict, 'rejected');

  assert.deepEqual(await setup.pollOnce(), []);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(await setup.record(id), record);
  assert.deepEqual(await readdir(setup.publishDir), [`${id}.json`]);
});

test('--once on two repos rejects the invalid request and runs the complete one', async () => {
  const complete = jobId(2);
  const invalid = jobId(1);
  const landing = { ...BOTH, kind: 'landing' };
  setup.pushRequest('alpha', complete, landing);
  setup.pushRequest('beta', complete, landing);
  setup.pushRequest('alpha', invalid, { kind: 'test-only' });
  const lines = await setup.pollOnce();
  const [alpha, beta] = (await setup.record(complete)).repos.map(({ candidate }) => candidate);
  assert.deepEqual(withoutAuditStarts(lines), [
    `job ${invalid}: rejected: alpha: the tag's message is not a queue request: repos: is required: a queue request holds kind, repos and, for a repro request, reproduces, and nothing else`,
    `job ${complete}: alpha: main is now ${alpha}`,
    `job ${complete}: beta: main is now ${beta}`,
  ]);
  assert.deepEqual(await setup.recordFiles(), [`${invalid}.json`, `${complete}.json`]);
  assert.deepEqual((await readdir(setup.publishDir)).sort(), [`${invalid}.json`, `${complete}.json`]);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(setup.queueRefs('beta'), []);
});

test('newJobId makes a job ID, and an ID made 2 ms later sorts after it', (t) => {
  // 33 ms is 1 * 32 + 1, `11` in base 32.
  t.mock.timers.enable({ apis: ['Date'], now: 33 });
  const first = newJobId();
  t.mock.timers.tick(2);
  const later = newJobId();
  assert.match(first, JOB_ID);
  assert.match(later, JOB_ID);
  assert.ok(first < later, `${first} sorts before ${later}`);
  // The first 10 characters are the time in milliseconds.
  assert.equal(first.slice(0, 10), '0000000011');
  assert.equal(later.slice(0, 10), '0000000013');
  t.mock.timers.reset();
  assert.match(newJobId(), JOB_ID);
});

test('sendRequest pushes a request that the queue reads as a job, and leaves no tag', async () => {
  const requests = await reader();
  const queueGit = createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 });
  const commit = git(['rev-parse', 'main'], setup.remote('alpha'));
  // The commit must be in the bare clone, as main is after the queue fetched it.
  git(['fetch', '-q', setup.config.repos.alpha.url, 'main'], clonePath(setup.config, 'alpha'));
  const id = newJobId();
  const request = { kind: 'audit', repos: ['alpha'] };
  await sendRequest({ git: queueGit, config: setup.config, name: 'alpha', id, commit, request });
  assert.equal(git(['tag', '--list'], clonePath(setup.config, 'alpha')), '');
  const { requests: listed, unlisted } = await requests.list();
  assert.deepEqual(await requests.check(id, listed.get(id), unlisted), {
    job: { id, kind: 'audit', repos: [{ name: 'alpha', requested: commit }] },
  });
});

test('a repro request becomes a job that names the job it reproduces', async () => {
  const requests = await reader();
  const commit = setup.pushRequest('alpha', jobId(2), { kind: 'repro', repos: ['alpha'], reproduces: jobId(1) });
  const { requests: listed, unlisted } = await requests.list();
  assert.deepEqual(await requests.check(jobId(2), listed.get(jobId(2)), unlisted), {
    job: { id: jobId(2), kind: 'repro', repos: [{ name: 'alpha', requested: commit }], reproduces: jobId(1) },
  });
});

test('a failed push of sendRequest throws, names the repo, and leaves no tag', async () => {
  await reader();
  const queueGit = createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 });
  git(['fetch', '-q', setup.config.repos.alpha.url, 'main'], clonePath(setup.config, 'alpha'));
  const config = { ...setup.config, repos: { alpha: { url: `${setup.config.repos.alpha.url}-gone` } } };
  await assert.rejects(
    sendRequest({
      git: queueGit,
      config,
      name: 'alpha',
      id: newJobId(),
      commit: git(['rev-parse', 'FETCH_HEAD'], clonePath(setup.config, 'alpha')),
      request: { kind: 'audit', repos: ['alpha'] },
    }),
    /^Error: alpha: git push .* failed: /,
  );
  assert.equal(git(['tag', '--list'], clonePath(setup.config, 'alpha')), '');
});

test('a failed publish of a rejection is run again at the next poll', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, 'not json');
  await writeFile(join(setup.publishDir, 'fail'), '');
  const lines = await setup.pollOnce();
  assert.match(lines.at(-1), new RegExp(`^job ${id}: the publish command exited 1; the next poll runs it again`));
  assert.deepEqual(await setup.recordFiles(), [`${id}.json`, `${id}.unpublished`]);
  // The record is written, so the refs go even though the publish failed.
  assert.deepEqual(setup.queueRefs('alpha'), []);

  await rm(join(setup.publishDir, 'fail'));
  assert.deepEqual(await setup.pollOnce(), []);
  assert.deepEqual(await setup.recordFiles(), [`${id}.json`]);
  assert.deepEqual(await readdir(setup.publishDir), [`${id}.json`]);
});
