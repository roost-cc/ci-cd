import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, test } from 'node:test';

import { startQueue } from '../../lib/queue/cli.mjs';
import { runJob } from '../../lib/queue/job.mjs';
import { createVmPool } from '../../lib/queue/provider.mjs';
import { clonePath } from '../../lib/queue/requests.mjs';
import { validateQueueRecord } from '../../lib/schemas.mjs';
import { createFakeProvider } from './fake-provider.mjs';
import { createRemotes, git, jobId, withoutAuditStarts } from './helpers.mjs';

const BOTH = { kind: 'test-only', repos: ['alpha', 'beta'] };
const PASSING_GATE = JSON.parse(await readFile(new URL('./fixtures/record.json', import.meta.url), 'utf8')).repos[0]
  .gate;

let setup;
beforeEach(async () => {
  setup = await createRemotes(['alpha', 'beta']);
});
afterEach(() => setup.cleanup());

/** Pushes the request `id` to alpha and beta; resolves to each repo's requested commit. */
function pushBoth(id, request = BOTH) {
  return { alpha: setup.pushRequest('alpha', id, request), beta: setup.pushRequest('beta', id, request) };
}

/** The record of `id`, checked against the record schema. */
async function record(id) {
  const value = await setup.record(id);
  assert.ok(value, `job ${id} has a record`);
  assert.deepEqual(await validateQueueRecord(value), []);
  return value;
}

/** The provider calls after the start's sweep. */
const jobCalls = (provider) => provider.calls.filter(([name]) => name !== 'list');

test('a test-only request in two repos runs on one VM and ends with a published record, no refs and no VM', async () => {
  const id = jobId(1);
  const requested = pushBoth(id);
  const provider = createFakeProvider();
  assert.deepEqual(withoutAuditStarts(await setup.pollOnce({}, provider)), []);

  const { image } = setup.config.job;
  const artifacts = join(setup.config.artifacts_dir, id);
  const docker = (repo) =>
    `docker run --rm --network host -v /var/run/docker.sock:/var/run/docker.sock -v /work:/work -v /artifacts:/artifacts -w /work/${repo} -e CI_ARTIFACTS_DIR=/artifacts/${repo} ${image} ci gate --mode full`;
  const value = await record(id);
  const [alpha, beta] = value.repos;
  const clone = ({ name, candidate, base }) =>
    `git clone -q /work/${name}.bundle /work/${name} && git -C /work/${name} checkout -q ${candidate} && git -C /work/${name} update-ref refs/remotes/origin/main ${base}`;
  assert.deepEqual(jobCalls(provider), [
    ['create', 'gate'],
    ['run', 'vm-1', 'cat > /work/alpha.bundle'],
    ['run', 'vm-1', clone(alpha)],
    ['run', 'vm-1', 'cat > /work/beta.bundle'],
    ['run', 'vm-1', clone(beta)],
    ['run', 'vm-1', docker('alpha')],
    ['run', 'vm-1', docker('beta')],
    ['collect', 'vm-1', '/artifacts', artifacts],
    ['destroy', 'vm-1'],
  ]);
  assert.equal(provider.vms.size, 0);

  assert.equal(value.verdict, 'pass');
  assert.equal(value.error, null);
  assert.equal(value.kind, 'test-only');
  assert.equal(value.image, image);
  assert.equal(value.reused_from, null);
  assert.equal(value.landing, null);
  assert.equal(value.artifacts, artifacts);
  for (const repo of ['alpha', 'beta']) {
    const entry = value.repos.find(({ name }) => name === repo);
    const main = git(['rev-parse', 'main'], setup.remote(repo));
    // The request contains main, so the candidate is the requested commit.
    assert.deepEqual(entry, {
      name: repo,
      requested: requested[repo],
      base: main,
      candidate: requested[repo],
      tree: git(['rev-parse', `${requested[repo]}^{tree}`], setup.remote(repo)),
      gate: PASSING_GATE,
    });
    assert.equal(await readFile(join(artifacts, `${repo}.log`), 'utf8'), `ci-cd: gate of ${repo}: pass\n`);
  }

  // The publish command ran with the record's path, and the refs are gone.
  assert.deepEqual(JSON.parse(await readFile(join(setup.publishDir, `${id}.json`), 'utf8')), value);
  assert.deepEqual(setup.queueRefs('alpha'), []);
  assert.deepEqual(setup.queueRefs('beta'), []);
});

test("the bundle that reaches the VM clones and checks out the candidate, with main's history", async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, { kind: 'test-only', repos: ['alpha'] }, { files: { 'a.txt': 'a\n' } });
  const main = setup.advanceMain('alpha', { 'b.txt': 'b\n' });
  const provider = createFakeProvider();
  await setup.pollOnce({}, provider);
  const { candidate, base } = (await record(id)).repos[0];
  assert.equal(base, main);

  const bundle = join(setup.dir, 'alpha.bundle');
  await writeFile(bundle, provider.disks.get('vm-1').get('/work/alpha.bundle'));
  const work = join(setup.dir, 'vm-work', 'alpha');
  // The command that runs on the VM.
  git(['clone', '-q', bundle, work]);
  git(['-C', work, 'checkout', '-q', candidate]);
  git(['-C', work, 'update-ref', 'refs/remotes/origin/main', base]);
  assert.equal(git(['rev-parse', 'HEAD'], work), candidate);
  assert.equal(git(['rev-parse', 'origin/main'], work), main);
  assert.deepEqual((await readdir(work)).sort(), ['.git', 'a.txt', 'b.txt']);
});

test('a merge conflict ends the job with verdict fail, names the repo, and starts no VM', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH);
  setup.pushRequest('beta', id, BOTH, { files: { 'b.txt': 'branch\n' } });
  const main = setup.advanceMain('beta', { 'b.txt': 'main\n' });
  const provider = createFakeProvider();
  await setup.pollOnce({}, provider);
  const value = await record(id);
  assert.equal(value.verdict, 'fail');
  assert.equal(value.error, 'beta: the merge with main conflicts in b.txt');
  assert.equal(value.image, null);
  assert.equal(value.artifacts, null);
  assert.deepEqual(value.repos[1], {
    name: 'beta',
    requested: value.repos[1].requested,
    base: main,
    candidate: null,
    tree: null,
    gate: null,
  });
  assert.deepEqual(jobCalls(provider), []);
  assert.deepEqual(setup.queueRefs('beta'), []);
});

test("a gate that fails gives verdict fail with each repo's gate.json", async () => {
  const id = jobId(1);
  pushBoth(id);
  await setup.pollOnce({}, createFakeProvider({ gates: { beta: 'fail' } }));
  const value = await record(id);
  assert.equal(value.verdict, 'fail');
  assert.equal(value.error, null);
  assert.deepEqual(
    value.repos.map(({ gate }) => gate.verdict),
    ['pass', 'fail'],
  );
});

test('a missing gate.json gives verdict error and names the repo', async () => {
  const id = jobId(1);
  pushBoth(id);
  await setup.pollOnce({}, createFakeProvider({ gates: { alpha: 'missing' } }));
  const value = await record(id);
  assert.equal(value.verdict, 'error');
  assert.equal(value.error, 'alpha: the gate wrote no gate.json');
  assert.deepEqual(
    value.repos.map(({ gate }) => gate?.verdict ?? null),
    [null, 'pass'],
  );
});

test('a gate.json that fails the gate schema gives verdict error, even beside a failed gate', async () => {
  const id = jobId(1);
  pushBoth(id);
  await setup.pollOnce({}, createFakeProvider({ gates: { alpha: 'fail', beta: 'invalid' } }));
  const value = await record(id);
  assert.equal(value.verdict, 'error');
  assert.match(value.error, /^beta: gate\.json is not a gate result: mode: is required/);
  assert.equal(value.repos[1].gate, null);
});

test('a job that runs past job.timeout_minutes loses its VM and gets verdict error', async () => {
  const id = jobId(1);
  pushBoth(id);
  const provider = createFakeProvider({ gates: { beta: 'hang' } });
  // 60 ms: the test does not wait a minute.
  const timeout = 0.001;
  await setup.pollOnce({ job: { ...setup.config.job, timeout_minutes: timeout } }, provider);
  const value = await record(id);
  assert.equal(value.verdict, 'error');
  assert.equal(value.error, `the job ran past job.timeout_minutes (${timeout})`);
  assert.deepEqual(jobCalls(provider).at(-1), ['destroy', 'vm-1']);
  assert.equal(provider.vms.size, 0);
  assert.deepEqual(setup.queueRefs('alpha'), []);
});

/**
 * Runs a prepared one-repo job with runJob on a real VM pool and `provider`,
 * with a git whose bundle is empty; resolves to the record, or null.
 */
function runPrepared(provider, { stopping = new AbortController().signal, timeout = 60 } = {}) {
  const config = { ...setup.config, job: { ...setup.config.job, timeout_minutes: timeout } };
  const candidate = { name: 'alpha', requested: 'a', base: 'a', candidate: 'a', tree: 'a' };
  const git = { stream: () => ({ stdout: Readable.from([]), result: Promise.resolve({ ok: true }) }) };
  return runJob({
    config,
    git,
    pool: createVmPool(provider, { log: () => {} }),
    provider,
    prepared: {
      job: { id: jobId(1), kind: 'test-only' },
      started: new Date(),
      candidates: [candidate],
      image: config.job.image,
    },
    stopping,
    log: () => {},
  });
}

// Waits until the provider holds no VM.
async function noVms(provider) {
  while (provider.vms.size > 0) await new Promise((resolve) => setTimeout(resolve, 5));
}

test('a VM create that runs past job.timeout_minutes gives verdict error, and its VM is destroyed when it ends', async () => {
  const provider = createFakeProvider();
  const release = provider.holdCreates();
  // 30 ms.
  const timeout = 0.0005;
  const value = await runPrepared(provider, { timeout });
  assert.equal(value.verdict, 'error');
  assert.equal(value.error, noVmText(timeout));
  release();
  await noVms(provider);
});

// The error of a job that got no VM within its time limit.
function noVmText(timeout) {
  return `no VM was ready within job.timeout_minutes (${timeout}): no VM slot was free, or the VM create did not end`;
}

test('a job that waits for a slot past its limit gets an error text that names the wait', async () => {
  const id = jobId(1);
  pushBoth(id);
  // The only slot goes to a leaked VM that the sweep cannot destroy.
  const provider = createFakeProvider({ maxVms: 1, leaked: ['old-1'] });
  provider.destroy = async () => {
    throw new Error('the provider is down');
  };
  // 300 ms.
  const timeout = 0.005;
  await setup.pollOnce({ job: { ...setup.config.job, timeout_minutes: timeout } }, provider);
  const value = await record(id);
  assert.equal(value.verdict, 'error');
  assert.equal(value.error, noVmText(timeout));
  assert.equal(jobCalls(provider).filter(([name]) => name === 'create').length, 0);
});

// Each point of a job's life where a stop can arrive. `arm(provider, stop)` makes the stop happen there.
const STOPS = {
  'during the VM create': (provider, stop) => {
    const release = provider.holdCreates();
    const create = provider.create;
    provider.create = async (size) => {
      const made = create(size);
      stop();
      release();
      return made;
    };
  },
  'during the gate run': (provider, stop) => {
    const run = provider.run;
    provider.run = async (vm, command, options) => {
      if (command.startsWith('docker run')) stop();
      return run(vm, command, options);
    };
  },
  'during the release of the VM': (provider, stop) => {
    const destroy = provider.destroy;
    provider.destroy = async (vm) => {
      stop();
      return destroy(vm);
    };
  },
};

for (const [when, arm] of Object.entries(STOPS)) {
  test(`a stop ${when} ends the job with no record, and no VM`, async () => {
    const provider = createFakeProvider();
    const stopping = new AbortController();
    arm(provider, () => stopping.abort());
    assert.equal(await runPrepared(provider, { stopping: stopping.signal }), null);
    await noVms(provider);
  });
}

test('a provider that cannot make a VM gives verdict error', async () => {
  const id = jobId(1);
  pushBoth(id);
  const provider = createFakeProvider();
  provider.create = async () => {
    throw new Error('no capacity');
  };
  await setup.pollOnce({}, provider);
  const value = await record(id);
  assert.equal(value.verdict, 'error');
  assert.equal(value.error, 'the provider could not make a VM: no capacity');
  assert.equal(value.artifacts, null);
});

test('a second request with the same image and trees starts no VM and names the first job in reused_from', async () => {
  const first = jobId(1);
  pushBoth(first);
  await setup.pollOnce();
  const passed = await record(first);

  // A new empty commit on each branch: new commits, the same trees.
  const second = jobId(2);
  const requested = pushBoth(second);
  const provider = createFakeProvider();
  await setup.pollOnce({}, provider);
  const value = await record(second);
  assert.deepEqual(jobCalls(provider), []);
  assert.equal(value.verdict, 'pass');
  assert.equal(value.reused_from, first);
  assert.equal(value.artifacts, null);
  assert.deepEqual(
    value.repos.map(({ requested: commit, tree, gate }) => ({ commit, tree, gate })),
    passed.repos.map(({ name, tree, gate }) => ({ commit: requested[name], tree, gate })),
  );
  assert.deepEqual(setup.queueRefs('alpha'), []);

  // A third reuse names the job that ran the gates, not the one that reused them.
  const third = jobId(3);
  pushBoth(third);
  await setup.pollOnce({}, provider);
  assert.equal((await record(third)).reused_from, first);
});

test('another image does not reuse a passing record', async () => {
  const first = jobId(1);
  pushBoth(first);
  await setup.pollOnce();
  const second = jobId(2);
  pushBoth(second);
  const provider = createFakeProvider();
  const image = `registry.example.invalid/other@sha256:${'a'.repeat(64)}`;
  await setup.pollOnce({ job: { ...setup.config.job, image } }, provider);
  const value = await record(second);
  assert.equal(value.reused_from, null);
  assert.equal(value.image, image);
  assert.deepEqual(jobCalls(provider)[0], ['create', 'gate']);
});

test('the queue starts no more jobs than the provider has VMs, in job-ID order', async () => {
  const ids = [jobId(1), jobId(2), jobId(3)];
  // Each request in its own repo with its own tree, so none reuses another.
  for (const [index, id] of ids.entries()) {
    const request = { kind: 'test-only', repos: ['alpha'] };
    setup.pushRequest('alpha', id, request, { files: { [`f${index}.txt`]: `${index}\n` } });
  }
  // Each gate hangs until the job's time limit, 600 ms, so the jobs overlap.
  const provider = createFakeProvider({ maxVms: 2, gates: { alpha: 'hang' } });
  const overrides = { job: { ...setup.config.job, timeout_minutes: 0.01 } };
  await setup.pollOnce(overrides, provider);
  assert.equal(provider.peak, 2);
  assert.deepEqual(await setup.recordFiles(), [`${ids[0]}.json`, `${ids[1]}.json`]);
  assert.deepEqual(setup.queueRefs('alpha'), [ids[2]]);
  await setup.pollOnce(overrides, provider);
  assert.ok((await setup.recordFiles()).includes(`${ids[2]}.json`));
});

test('a stop ends a running job with no record, and its refs stay', async () => {
  const id = jobId(1);
  pushBoth(id);
  const provider = createFakeProvider({ gates: { alpha: 'hang' } });
  const queue = startQueue({ config: setup.config, provider, log: () => {} });
  // Waits until the job's gate runs.
  while (!provider.calls.some(([name, , command]) => name === 'run' && command.startsWith('docker run'))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await queue.stop();
  assert.equal(await setup.record(id), null);
  assert.equal(provider.vms.size, 0);
  assert.deepEqual(setup.queueRefs('alpha'), [id]);
  assert.deepEqual(setup.queueRefs('beta'), [id]);
});

test('a running job is not started a second time by the next poll', async () => {
  const id = jobId(1);
  pushBoth(id);
  const provider = createFakeProvider({ gates: { alpha: 'hang' } });
  const queue = startQueue({ config: { ...setup.config, poll_seconds: 0.02 }, provider, log: () => {} });
  // Several polls run while the job hangs.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await queue.stop();
  assert.equal(provider.calls.filter(([name]) => name === 'create').length, 1);
});

test('the bare clone keeps the candidate as refs/candidates/<job-id>', async () => {
  const id = jobId(1);
  pushBoth(id);
  await setup.pollOnce();
  const { candidate } = (await record(id)).repos[0];
  assert.equal(git(['rev-parse', `refs/candidates/${id}`], clonePath(setup.config, 'alpha')), candidate);
});
