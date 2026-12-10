import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { startQueue } from '../../lib/queue/cli.mjs';
import { journalPath, readJournals } from '../../lib/queue/landing.mjs';
import { writeJsonAtomic } from '../../lib/queue/records.mjs';
import { validateQueueRecord } from '../../lib/schemas.mjs';
import { createFakeProvider } from './fake-provider.mjs';
import { createRemotes, git, jobId, withoutAuditStarts } from './helpers.mjs';

const BOTH = { kind: 'landing', repos: ['alpha', 'beta'] };
const ALPHA = { kind: 'landing', repos: ['alpha'] };
// A push is tried again at once, so the tests do not wait.
const NO_WAIT = { push: { attempts: 5, backoff_seconds: 0 } };

let setup;
beforeEach(async () => {
  setup = await createRemotes(['alpha', 'beta']);
});
afterEach(() => setup.cleanup());

/** The record of `id`, checked against the record schema. */
async function record(id) {
  const value = await setup.record(id);
  assert.ok(value, `job ${id} has a record`);
  assert.deepEqual(await validateQueueRecord(value), []);
  return value;
}

/** The remote's main. */
const main = (name) => git(['rev-parse', 'main'], setup.remote(name));

/** The landing journal of `id`, or null. */
async function journal(id) {
  try {
    return JSON.parse(await readFile(journalPath(setup.config, id), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** A fake provider whose gate of `repo` moves that repo's main the first time it runs. */
function movingMain(repo) {
  let moved = false;
  return createFakeProvider({
    onGate: (name) => {
      if (name !== repo || moved) return;
      moved = true;
      setup.advanceMain(repo, { 'moved.txt': 'moved\n' });
    },
  });
}

test('a two-repo landing moves each main to its candidate in order, from a journal, and records both steps', async () => {
  const id = jobId(1);
  const old = { alpha: main('alpha'), beta: main('beta') };
  setup.pushRequest('alpha', id, BOTH, { files: { 'a.txt': 'a\n' } });
  setup.pushRequest('beta', id, BOTH);
  // alpha's main moves before the test, so alpha's candidate is a merge commit.
  old.alpha = setup.advanceMain('alpha', { 'm.txt': 'm\n' });
  const path = journalPath(setup.config, id);
  const alphaPushes = setup.hookMain('alpha', { show: path });
  const betaPushes = setup.hookMain('beta', { show: path });
  await setup.pollOnce();

  const value = await record(id);
  const candidate = (name) => value.repos.find((repo) => repo.name === name).candidate;
  assert.equal(value.kind, 'landing');
  assert.equal(value.verdict, 'pass');
  assert.equal(main('alpha'), candidate('alpha'));
  assert.equal(main('beta'), candidate('beta'));
  assert.notEqual(candidate('alpha'), value.repos[0].requested);
  const steps = [
    { repo: 'alpha', old_main: old.alpha, new: candidate('alpha'), state: 'pushed' },
    { repo: 'beta', old_main: old.beta, new: candidate('beta'), state: 'pushed' },
  ];
  assert.deepEqual(value.landing, { state: 'landed', steps });

  // The journal existed before alpha's push, and was rewritten before beta's.
  const [atAlpha] = alphaPushes().map((text) => JSON.parse(text));
  const [atBeta] = betaPushes().map((text) => JSON.parse(text));
  assert.deepEqual(
    atAlpha.steps.map(({ state }) => state),
    ['pending', 'pending'],
  );
  assert.deepEqual(
    atBeta.steps.map(({ state }) => state),
    ['pushed', 'pending'],
  );
  assert.deepEqual(atAlpha.record, { ...value, finished: atAlpha.record.finished, landing: null });

  assert.equal(await journal(id), null);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(setup.queueRefs('beta'), []);
  assert.deepEqual(JSON.parse(await readFile(`${setup.publishDir}/${id}.json`, 'utf8')), value);
});

test('only one landing runs at a time, while a test-only job runs beside it', async () => {
  const [first, second, testOnly] = [jobId(1), jobId(2), jobId(3)];
  setup.pushRequest('alpha', first, ALPHA, { files: { 'one.txt': '1\n' } });
  setup.pushRequest('alpha', second, ALPHA, { files: { 'two.txt': '2\n' } });
  setup.pushRequest('beta', testOnly, { kind: 'test-only', repos: ['beta'] });
  const provider = createFakeProvider({ maxVms: 3 });
  // Each create waits until two VMs exist: the first landing's and the test-only job's.
  const release = provider.holdCreates();
  const queue = startQueue({ config: setup.config, provider, once: true, log: () => {} });
  const deadline = Date.now() + 10_000;
  while (provider.calls.filter(([name]) => name === 'create').length < 2) {
    assert.ok(Date.now() < deadline, 'the test-only job starts beside the landing');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  release();
  await queue.finished;
  assert.equal(provider.peak, 2);
  assert.equal((await record(first)).landing.state, 'landed');
  assert.equal((await record(testOnly)).verdict, 'pass');
  assert.equal(await setup.record(second), null);
  assert.deepEqual(setup.queueRefs('alpha'), [second]);

  // The next poll lands the second job on the main that the first one landed.
  const landed = main('alpha');
  await setup.pollOnce();
  const value = await record(second);
  assert.equal(value.repos[0].base, landed);
  assert.equal(main('alpha'), value.repos[0].candidate);
});

test('a push that a remote hook refuses once is tried again and lands', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, ALPHA);
  const pushes = setup.hookMain('alpha', { refuse: 1 });
  const lines = withoutAuditStarts(await setup.pollOnce(NO_WAIT));
  const value = await record(id);
  assert.equal(pushes().length, 2);
  assert.equal(value.landing.state, 'landed');
  assert.equal(main('alpha'), value.repos[0].candidate);
  assert.equal(lines.length, 2);
  assert.match(
    lines[0],
    new RegExp(`^job ${id}: alpha: attempt 1 of 5 failed: git push failed: .*the test hook refuses this push`, 's'),
  );
  assert.equal(lines[1], `job ${id}: alpha: main is now ${value.repos[0].candidate}`);
});

test('a landing whose push fails push.attempts times goes on from its journal at the next start', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  setup.pushRequest('beta', id, BOTH);
  const alphaPushes = setup.hookMain('alpha');
  setup.hookMain('beta', { refuse: 1 });
  const once = { push: { attempts: 1, backoff_seconds: 0 } };
  const lines = await setup.pollOnce(once);

  assert.equal(await setup.record(id), null);
  const kept = await journal(id);
  assert.deepEqual(
    kept.steps.map(({ repo, state }) => [repo, state]),
    [
      ['alpha', 'pushed'],
      ['beta', 'pending'],
    ],
  );
  assert.equal(main('alpha'), kept.steps[0].new);
  assert.equal(main('beta'), kept.steps[1].old_main);
  assert.match(
    lines.at(-1),
    /: beta: the push failed 1 times; the last time: git push failed: .*the test hook refuses this push/s,
  );
  assert.match(lines.at(-1), /the queue goes on from .*journal.* at the next poll$/);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);

  // The next start finishes the landing, and does not push alpha again.
  const again = await setup.pollOnce(once);
  const value = await record(id);
  assert.equal(value.landing.state, 'landed');
  assert.equal(main('beta'), kept.steps[1].new);
  assert.equal(alphaPushes().length, 1);
  assert.deepEqual(again, [`job ${id}: beta: main is now ${kept.steps[1].new}`]);
  assert.equal(await journal(id), null);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

// Each point of a landing where a stop can arrive: the log line that triggers
// it, and each step's state that the journal keeps.
const LANDING_STOPS = [
  { when: 'after the first push', line: /: alpha: main is now /, refuse: 0, kept: ['pushed', 'pending'] },
  { when: 'after a failed attempt', line: /: alpha: attempt 1 of /, refuse: 1, kept: ['pending', 'pending'] },
];

for (const { when, line, refuse, kept } of LANDING_STOPS) {
  test(`a stop ${when} keeps the later steps pending, and the next start lands them`, async () => {
    const id = jobId(1);
    setup.pushRequest('alpha', id, BOTH);
    setup.pushRequest('beta', id, BOTH);
    const alphaPushes = setup.hookMain('alpha', { refuse });
    const betaPushes = setup.hookMain('beta');
    const config = { ...setup.config, push: { attempts: 5, backoff_seconds: 60 } };
    const queue = startQueue({
      config,
      provider: createFakeProvider(),
      log: (text) => {
        if (line.test(text)) queue.stop();
      },
    });
    await queue.finished;
    assert.equal(await setup.record(id), null);
    assert.deepEqual(
      (await journal(id)).steps.map(({ state }) => state),
      kept,
    );
    assert.equal(betaPushes().length, 0);
    assert.deepEqual(setup.queueRefs('beta'), [id]);

    await setup.pollOnce();
    const value = await record(id);
    assert.equal(value.landing.state, 'landed');
    assert.equal(main('beta'), value.repos[1].candidate);
    assert.equal(alphaPushes().length, refuse + 1);
    assert.equal(betaPushes().length, 1);
  });
}

test('a one-repo landing whose main moved after the test is tested again on the new main and lands', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, ALPHA, { files: { 'a.txt': 'a\n' } });
  const provider = movingMain('alpha');
  const lines = await setup.pollOnce({}, provider);
  assert.equal(await setup.record(id), null);
  assert.equal(await journal(id), null);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.match(lines.at(-1), /alpha: the lease refused the push: main moved since the job tested it; nothing landed/);
  const moved = main('alpha');

  const again = await setup.pollOnce({}, provider);
  const value = await record(id);
  // The commit that moved main skipped the queue, so the audit tests it on a VM of its own.
  assert.match(again.join('\n'), new RegExp(`^audit: alpha ${moved} has no record; queued job `, 'm'));
  assert.equal(provider.calls.filter(([name]) => name === 'create').length, 3);
  assert.equal(value.repos[0].base, moved);
  assert.equal(value.landing.state, 'landed');
  assert.equal(main('alpha'), value.repos[0].candidate);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

test('a two-repo landing whose second lease is refused stops, keeps its journal and refs, and holds all landing', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  setup.pushRequest('beta', id, BOTH);
  // beta's main moves after the test; alpha's push lands first.
  await setup.pollOnce({}, movingMain('beta'));
  const value = await record(id);
  const candidate = (name) => value.repos.find((repo) => repo.name === name).candidate;
  assert.equal(value.landing.state, 'stopped');
  assert.deepEqual(
    value.landing.steps.map(({ repo, state }) => [repo, state]),
    [
      ['alpha', 'pushed'],
      ['beta', 'pending'],
    ],
  );
  assert.equal(main('alpha'), candidate('alpha'));
  assert.notEqual(main('beta'), candidate('beta'));
  assert.deepEqual(JSON.parse(await readFile(`${setup.publishDir}/${id}.json`, 'utf8')), value);
  assert.deepEqual((await journal(id)).steps, value.landing.steps);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.deepEqual(setup.queueRefs('beta'), [id]);

  // Another landing waits, and a later start keeps the stop.
  const next = jobId(2);
  setup.pushRequest('alpha', next, ALPHA, { files: { 'n.txt': 'n\n' } });
  const landed = main('alpha');
  const lines = await setup.pollOnce();
  assert.equal(await setup.record(next), null);
  assert.equal(main('alpha'), landed);
  assert.deepEqual(setup.queueRefs('alpha'), [id, next]);
  // The commit that moved beta's main skipped the queue: the audit tests it.
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    `job ${id}: its landing stopped partway; the queue lands nothing until ${journalPath(setup.config, id)} is removed`,
  );
  assert.match(lines[1], new RegExp(`^audit: beta ${main('beta')} has no record; queued job `));

  // Once the journal is removed, the queue deletes the stopped job's refs and lands again.
  await rm(journalPath(setup.config, id));
  await setup.pollOnce();
  assert.equal((await record(next)).landing.state, 'landed');
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(setup.queueRefs('beta'), []);
});

test('a landing job that reuses a passing record starts no VM and lands its own candidates', async () => {
  const first = jobId(1);
  setup.pushRequest('alpha', first, { kind: 'test-only', repos: ['alpha'] });
  await setup.pollOnce();
  const second = jobId(2);
  setup.pushRequest('alpha', second, ALPHA);
  const provider = createFakeProvider();
  await setup.pollOnce({}, provider);
  const value = await record(second);
  assert.deepEqual(
    provider.calls.filter(([name]) => name !== 'list'),
    [],
  );
  assert.equal(value.reused_from, first);
  assert.equal(value.landing.state, 'landed');
  assert.equal(main('alpha'), value.repos[0].candidate);
});

test('a journal left beside a landed record is removed at the next start', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, ALPHA);
  await setup.pollOnce();
  const value = await record(id);
  // A queue that stopped after it wrote the record and before it removed the journal.
  await writeJsonAtomic(journalPath(setup.config, id), {
    record: { ...value, landing: null },
    steps: value.landing.steps,
  });
  const landed = main('alpha');
  await setup.pollOnce();
  assert.equal(await journal(id), null);
  assert.equal(main('alpha'), landed);
  assert.deepEqual(await setup.record(id), value);
});

test('a journal that a landing removes while the queue reads the journals is skipped', async () => {
  // A dangling link is a journal that is listed and then gone when it is read.
  await mkdir(join(setup.config.work_dir, 'journal'), { recursive: true });
  await symlink(join(setup.dir, 'gone.json'), journalPath(setup.config, jobId(1)));
  assert.deepEqual(await readJournals(setup.config), []);
});

test('a landing job whose gate fails lands nothing', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, ALPHA);
  const before = main('alpha');
  await setup.pollOnce({}, createFakeProvider({ gates: { alpha: 'fail' } }));
  const value = await record(id);
  assert.equal(value.verdict, 'fail');
  assert.equal(value.landing, null);
  assert.equal(main('alpha'), before);
  assert.equal(await journal(id), null);
});
