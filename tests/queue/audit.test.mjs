import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { auditPath, createAudit } from '../../lib/queue/audit.mjs';
import { createGit } from '../../lib/queue/git.mjs';
import { journalPath, writeJournal } from '../../lib/queue/landing.mjs';
import { jobRecord, readRecords, writeJsonAtomic } from '../../lib/queue/records.mjs';
import { clonePath } from '../../lib/queue/requests.mjs';
import { validateQueueRecord } from '../../lib/schemas.mjs';
import { createRemotes, git, jobId } from './helpers.mjs';

const AUTHOR = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const LANDING = { kind: 'landing', repos: ['alpha'] };
const TEST_ONLY = { kind: 'test-only', repos: ['alpha'] };

let setup;
beforeEach(async () => {
  setup = await createRemotes(['alpha']);
});
afterEach(() => setup.cleanup());

/** The remote's main. */
const main = () => git(['rev-parse', 'main'], setup.remote('alpha'));

/** The main that alpha's audit file holds. */
async function audited() {
  return JSON.parse(await readFile(auditPath(setup.config, 'alpha'), 'utf8')).main;
}

/** An audit on the setting's config, with `git` (the queue's git by default); its log goes to `lines`. */
function audit(lines, git = queueGit()) {
  return createAudit({ config: setup.config, git, log: (line) => lines.push(line) });
}

function queueGit() {
  return createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 });
}

/** alpha's client checkout, where the tests make commits that are not on main yet. */
const client = () => join(setup.dir, 'clients', 'alpha');

/** Makes an empty commit with the message `message` in alpha's client checkout; returns the commit. */
function commitInClient(message) {
  git([...AUTHOR, 'commit', '-q', '--allow-empty', '-m', message], client());
  return git(['rev-parse', 'HEAD'], client());
}

test('the first start writes the current main and queues no job, whatever history main has', async () => {
  setup.advanceMain('alpha', { 'old.txt': 'old\n' });
  setup.advanceMain('alpha', { 'older.txt': 'older\n' });
  const lines = await setup.pollOnce();
  assert.equal(await audited(), main());
  assert.deepEqual(lines, [`audit: alpha: starts at ${main()}`]);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(await setup.recordFiles(), []);
});

test('a direct push of one commit gets an audit job that tests the commit and lands nothing', async () => {
  await setup.pollOnce();
  const commit = setup.advanceMain('alpha', { 'direct.txt': 'direct\n' });
  const lines = await setup.pollOnce();

  const records = await readRecords(setup.config.records_dir);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.deepEqual(await validateQueueRecord(record), []);
  assert.equal(record.kind, 'audit');
  assert.equal(record.verdict, 'pass');
  assert.equal(record.landing, null);
  assert.deepEqual(
    record.repos.map(({ name, requested, candidate, base }) => ({ name, requested, candidate, base })),
    [{ name: 'alpha', requested: commit, candidate: commit, base: commit }],
  );
  assert.deepEqual(JSON.parse(await readFile(join(setup.publishDir, `${record.job}.json`), 'utf8')), record);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(lines, [`audit: alpha ${commit} has no record; queued job ${record.job}`]);
  assert.equal(main(), commit);
  assert.equal(await audited(), commit);
});

test("a direct push of two commits gets two audit jobs, each on its own commit's tree", async () => {
  await setup.pollOnce();
  const first = setup.advanceMain('alpha', { 'one.txt': '1\n' });
  const second = setup.advanceMain('alpha', { 'two.txt': '2\n' });
  await setup.pollOnce();

  const records = await readRecords(setup.config.records_dir);
  assert.deepEqual(
    records.map(({ kind }) => kind),
    ['audit', 'audit'],
  );
  const byCommit = new Map(records.map((record) => [record.repos[0].requested, record.repos[0]]));
  for (const commit of [first, second]) {
    assert.equal(byCommit.get(commit).candidate, commit);
    assert.equal(byCommit.get(commit).tree, git(['rev-parse', `${commit}^{tree}`], setup.remote('alpha')));
  }
  assert.notEqual(byCommit.get(first).tree, byCommit.get(second).tree);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

test('the commits that a fast-forward landing and a merge landing brought in get no job', async () => {
  const base = main();
  const fastForward = jobId(1);
  const merged = jobId(2);
  // A branch of two commits, landed as a fast forward.
  const under = commitInClient('under');
  const tip = setup.pushRequest('alpha', fastForward, LANDING, { files: { 'ff.txt': 'ff\n' } });
  // A sibling of that branch, landed as a merge after it.
  git(['reset', '-q', '--hard', base], client());
  const sibling = setup.pushRequest('alpha', merged, LANDING, { files: { 's.txt': 's\n' } });

  // The first poll starts the audit and lands the fast forward, the second the merge, the third audits the merge.
  await setup.pollOnce();
  await setup.pollOnce();
  const lines = await setup.pollOnce();

  const landed = await readRecords(setup.config.records_dir);
  assert.deepEqual(
    landed.map(({ job }) => job),
    [fastForward, merged],
  );
  assert.equal(landed[0].repos[0].candidate, tip);
  assert.deepEqual(git(['rev-list', `${base}..${tip}`], setup.remote('alpha')).split('\n'), [tip, under]);
  const merge = landed[1].repos[0].candidate;
  assert.equal(main(), merge);
  assert.equal(git(['log', '-1', '--format=%P', merge], setup.remote('alpha')), `${tip} ${sibling}`);
  assert.deepEqual(lines, []);
  assert.equal(await audited(), merge);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

test('the commits of a landing whose journal exists and whose record does not get no job', async () => {
  await setup.pollOnce();
  const base = main();
  const commit = commitInClient('journaled');
  const tree = git(['rev-parse', `${commit}^{tree}`], client());
  const record = jobRecord({
    job: jobId(1),
    kind: 'landing',
    verdict: 'pass',
    started: new Date(),
    finished: new Date(),
    repos: [{ name: 'alpha', requested: commit, base, candidate: commit, tree }],
  });
  const journal = await writeJournal(setup.config, record);
  journal.steps[0].state = 'pushed';
  await writeJsonAtomic(journalPath(setup.config, record.job), journal);
  git(['push', '-q', setup.remote('alpha'), 'HEAD:main'], client());

  // The audit alone, so the queue does not finish the landing first.
  const lines = [];
  await audit(lines).run();
  assert.deepEqual(lines, []);
  assert.equal(await audited(), commit);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(await setup.recordFiles(), []);
});

test('a commit that a pass or fail record names as its candidate gets no job', async () => {
  await setup.pollOnce();
  const tested = jobId(1);
  // A commit on top of main is its own candidate.
  const commit = setup.pushRequest('alpha', tested, TEST_ONLY, { files: { 't.txt': 't\n' } });
  await setup.pollOnce();
  assert.equal((await setup.record(tested)).repos[0].candidate, commit);
  git(['push', '-q', setup.remote('alpha'), 'HEAD:main'], client());

  const lines = await setup.pollOnce();
  assert.deepEqual(lines, []);
  assert.equal(await audited(), commit);
  assert.deepEqual(await setup.recordFiles(), [`${tested}.json`]);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

test('a failed push of an audit request keeps the old main, and the next run queues the commit', async () => {
  await setup.pollOnce();
  const before = main();
  const commit = setup.advanceMain('alpha', { 'p.txt': 'p\n' });
  const real = queueGit();
  const refusing = (args, options) =>
    args[0] === 'push'
      ? Promise.resolve({ ok: false, code: 1, timedOut: false, stdout: '', stderr: 'the remote refuses' })
      : real(args, options);
  const lines = [];
  await audit(lines, refusing).run();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^audit: alpha: git push .* failed: the remote refuses; the next poll tries again$/);
  assert.equal(await audited(), before);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.equal(git(['tag', '--list'], clonePath(setup.config, 'alpha')), '');

  lines.length = 0;
  await audit(lines).run();
  const [id] = setup.queueRefs('alpha');
  assert.deepEqual(lines, [`audit: alpha ${commit} has no record; queued job ${id}`]);
  assert.equal(await audited(), commit);
});

test('badAuditCursorDoesNotSkipCommit: a file with no commit ID in main keeps the file and queues nothing, and the commit is queued once the file is correct', async () => {
  await setup.pollOnce();
  const path = auditPath(setup.config, 'alpha');
  const cases = [
    ['an empty object', '{}'],
    ['JSON null', 'null'],
    ['not JSON', '{'],
    ['a number', '{"main":5}'],
    ['a branch name', '{"main":"main"}'],
    ['upper-case hex', JSON.stringify({ main: main().toUpperCase() })],
  ];
  for (const [shape, text] of cases) {
    const before = main();
    const commit = setup.advanceMain('alpha', { [`${shape}.txt`]: `${shape}\n` });
    await writeFile(path, text);
    const lines = [];
    await audit(lines).run();
    assert.deepEqual(
      lines,
      [`audit: alpha: ${path} holds no commit ID in "main"; correct or remove the file; the next poll tries again`],
      shape,
    );
    assert.equal(await readFile(path, 'utf8'), text, shape);
    const refs = setup.queueRefs('alpha');

    await writeJsonAtomic(path, { main: before });
    lines.length = 0;
    await audit(lines).run();
    const [id] = setup.queueRefs('alpha').filter((ref) => !refs.includes(ref));
    assert.deepEqual(lines, [`audit: alpha ${commit} has no record; queued job ${id}`], shape);
    assert.equal(await audited(), commit, shape);
  }
});

test('a main the clone no longer has restarts the audit at the current main', async () => {
  await setup.pollOnce();
  const gone = '0123456789abcdef0123456789abcdef01234567';
  await writeJsonAtomic(auditPath(setup.config, 'alpha'), { main: gone });
  const lines = [];
  await audit(lines).run();
  assert.deepEqual(lines, [`audit: alpha: cannot read ${gone}; the audit starts again at ${main()}`]);
  assert.equal(await audited(), main());
  assert.deepEqual(setup.queueRefs('alpha'), []);
});
