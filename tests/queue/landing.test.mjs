import assert from 'node:assert/strict';
import { mkdir, readFile, symlink } from 'node:fs/promises';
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

/** The log line of a refused lease of `repo` in the job `id`. */
const refusedLine = (id, repo) =>
  `job ${id}: ${repo}: the lease refused the push: main moved since the job tested it; the queue tests the job again on the new main before any other landing`;

/** Each step of a landing as [repo, state]. */
const states = (steps) => steps.map(({ repo, state }) => [repo, state]);

test('a one-repo landing whose lease is refused keeps its journal, and the next poll tests it again on the new main and lands', async () => {
  const id = jobId(1);
  const tested = main('alpha');
  setup.pushRequest('alpha', id, ALPHA, { files: { 'a.txt': 'a\n' } });
  const provider = movingMain('alpha');
  const lines = await setup.pollOnce({}, provider);
  assert.equal(await setup.record(id), null);
  assert.deepEqual(states((await journal(id)).steps), [['alpha', 'refused']]);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.equal(lines.at(-1), refusedLine(id, 'alpha'));
  const moved = main('alpha');

  const again = await setup.pollOnce({}, provider);
  const value = await record(id);
  // The commit that moved main skipped the queue, so the audit tests it on a VM of its own.
  assert.match(again.join('\n'), new RegExp(`^audit: alpha ${moved} has no record; queued job `, 'm'));
  assert.equal(provider.calls.filter(([name]) => name === 'create').length, 3);
  assert.equal(value.verdict, 'pass');
  assert.equal(value.repos[0].base, moved);
  assert.equal(value.landing.state, 'landed');
  assert.deepEqual(
    value.landing.steps.map(({ repo, old_main, state }) => [repo, old_main, state]),
    [
      ['alpha', tested, 'refused'],
      ['alpha', moved, 'pushed'],
    ],
  );
  assert.equal(main('alpha'), value.repos[0].candidate);
  assert.equal(await journal(id), null);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

/**
 * Lands the two-repo job `id`, whose beta lease is refused after alpha's push.
 * @returns {Promise<{ kept: import('../../lib/queue/landing.mjs').Journal, lines: string[] }>}
 */
async function refuseBeta(id) {
  setup.pushRequest('alpha', id, BOTH, { files: { 'a.txt': 'a\n' } });
  setup.pushRequest('beta', id, BOTH, { files: { 'b.txt': 'b\n' } });
  // beta's main moves after the test; alpha's push lands first.
  const lines = await setup.pollOnce({}, movingMain('beta'));
  return { kept: await journal(id), lines };
}

test('a two-repo landing whose second lease is refused is tested again on the new main, and lands the rest before any other landing', async () => {
  const id = jobId(1);
  const tested = main('beta');
  const { kept, lines } = await refuseBeta(id);
  assert.equal(await setup.record(id), null);
  assert.deepEqual(states(kept.steps), [
    ['alpha', 'pushed'],
    ['beta', 'refused'],
  ]);
  assert.equal(main('alpha'), kept.steps[0].new);
  assert.equal(kept.steps[1].old_main, tested);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.deepEqual(setup.queueRefs('beta'), [id]);
  assert.equal(lines.at(-1), refusedLine(id, 'beta'));
  const moved = main('beta');
  assert.notEqual(moved, tested);

  // While the journal waits, a later landing job waits too, and a test-only job runs.
  const [later, testOnly] = [jobId(2), jobId(3)];
  setup.pushRequest('alpha', later, ALPHA, { files: { 'n.txt': 'n\n' } });
  setup.pushRequest('beta', testOnly, { kind: 'test-only', repos: ['beta'] });
  await setup.pollOnce();
  const value = await record(id);
  const repo = (name) => value.repos.find((entry) => entry.name === name);
  assert.equal(value.verdict, 'pass');
  assert.equal(value.landing.state, 'landed');
  assert.deepEqual(states(value.landing.steps), [
    ['alpha', 'pushed'],
    ['beta', 'refused'],
    ['beta', 'pushed'],
  ]);
  assert.deepEqual(value.landing.steps.slice(0, 2), kept.steps);
  assert.equal(value.landing.steps[2].old_main, moved);
  // alpha is tested as it is on main: its candidate is its main.
  assert.equal(repo('alpha').candidate, repo('alpha').base);
  assert.equal(repo('alpha').candidate, kept.steps[0].new);
  assert.equal(repo('beta').base, moved);
  assert.equal(main('beta'), repo('beta').candidate);
  assert.equal(await journal(id), null);
  assert.equal((await record(testOnly)).verdict, 'pass');
  assert.equal(await setup.record(later), null);
  assert.deepEqual(setup.queueRefs('alpha'), [later]);
  assert.deepEqual(setup.queueRefs('beta'), []);

  // The next poll lands the later job on the main that the roll-forward left.
  await setup.pollOnce();
  const next = await record(later);
  assert.equal(next.landing.state, 'landed');
  assert.equal(next.repos[0].base, kept.steps[0].new);
});

test('a roll-forward whose gate fails keeps what landed, records a partial landing, and the next poll lands the waiting job', async () => {
  const id = jobId(1);
  const { kept } = await refuseBeta(id);
  const moved = main('beta');
  const later = jobId(2);
  setup.pushRequest('alpha', later, ALPHA, { files: { 'n.txt': 'n\n' } });

  await setup.pollOnce({}, createFakeProvider({ gates: { beta: 'fail' } }));
  const value = await record(id);
  assert.equal(value.verdict, 'fail');
  assert.deepEqual(value.landing, { state: 'partial', steps: kept.steps });
  assert.equal(main('alpha'), kept.steps[0].new);
  assert.equal(main('beta'), moved);
  assert.equal(await journal(id), null);
  assert.deepEqual(setup.queueRefs('alpha'), [later]);
  assert.deepEqual(setup.queueRefs('beta'), []);
  assert.equal(await setup.record(later), null);

  await setup.pollOnce();
  assert.equal((await record(later)).landing.state, 'landed');
});

test('a queue stopped during a roll-forward writes no record and keeps the journal, and the next start lands the job', async () => {
  const id = jobId(1);
  const { kept } = await refuseBeta(id);
  // Only the roll-forward runs alpha's gate: alpha's main moved through the queue.
  let queue;
  const provider = createFakeProvider({
    onGate: (name) => {
      if (name === 'alpha') queue.stop();
    },
  });
  queue = startQueue({ config: setup.config, provider, log: () => {} });
  await queue.finished;
  assert.ok(provider.calls.some(([name, , command]) => name === 'run' && / -w \/work\/alpha /.test(command)));
  assert.equal(await setup.record(id), null);
  assert.deepEqual(await journal(id), kept);
  // The audit job of the commit that moved beta's main also keeps its ref.
  assert.ok(setup.queueRefs('beta').includes(id));

  await setup.pollOnce();
  const value = await record(id);
  assert.equal(value.landing.state, 'landed');
  assert.deepEqual(states(value.landing.steps), [
    ['alpha', 'pushed'],
    ['beta', 'refused'],
    ['beta', 'pushed'],
  ]);
  assert.equal(main('beta'), value.repos[1].candidate);
});

test('a landing request for a commit that main already contains pushes nothing, and its record says landed with no step', async () => {
  const id = jobId(1);
  const requested = setup.pushRequest('alpha', id, ALPHA, { files: { 'a.txt': 'a\n' } });
  git(['push', '-q', setup.remote('alpha'), `${requested}:refs/heads/main`], join(setup.dir, 'clients', 'alpha'));
  const contained = setup.advanceMain('alpha', { 'b.txt': 'b\n' });
  const pushes = setup.hookMain('alpha');
  await setup.pollOnce();
  const value = await record(id);
  assert.equal(value.verdict, 'pass');
  assert.equal(value.repos[0].base, contained);
  assert.equal(value.repos[0].candidate, contained);
  assert.deepEqual(value.landing, { state: 'landed', steps: [] });
  assert.equal(main('alpha'), contained);
  assert.equal(pushes().length, 0);
  assert.equal(await journal(id), null);
  assert.deepEqual(setup.queueRefs('alpha'), []);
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
