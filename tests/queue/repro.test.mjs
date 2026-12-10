// bin/ci queue repro on the machine where it runs (F-203 Design §4), with the
// fake docker of fixtures/docker first on PATH; and with --vm, the repro
// request and the queue's repro job (F-203 Design §5), with the fake provider.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGit } from '../../lib/queue/git.mjs';
import { readRecords } from '../../lib/queue/records.mjs';
import { requestRepro } from '../../lib/queue/repro.mjs';
import { JOB_ID, validateQueueRecord } from '../../lib/schemas.mjs';
import { createFakeProvider } from './fake-provider.mjs';
import { createRemotes, git, jobId } from './helpers.mjs';

const CI = fileURLToPath(new URL('../../bin/ci', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const BOTH = { kind: 'test-only', repos: ['alpha', 'beta'] };

let setup;
let configFile;
let recordFile;
/** @type {import('../../lib/queue/records.mjs').QueueRecord} */
let record;
before(async () => {
  setup = await createRemotes(['alpha', 'beta']);
  configFile = join(setup.dir, 'config.json');
  await writeFile(configFile, JSON.stringify(setup.config));
  const id = jobId(1);
  setup.pushRequest('alpha', id, BOTH, { files: { 'a.txt': 'requested\n' } });
  setup.pushRequest('beta', id, BOTH);
  // alpha's main moves after the request, so alpha's candidate is a merge.
  setup.advanceMain('alpha', { 'b.txt': 'landed\n' });
  await setup.pollOnce();
  record = await setup.record(id);
  recordFile = join(setup.config.records_dir, `${id}.json`);
});
after(() => setup.cleanup());

/**
 * Runs `bin/ci queue repro` on the record file `file`, with the fake docker
 * first on PATH; resolves to its exit code, its output, the fake's log lines
 * and the run directory it printed.
 */
async function repro(file, { fail } = {}) {
  const log = join(setup.dir, `docker-${Math.random().toString(36).slice(2)}.log`);
  await writeFile(log, '');
  const env = { ...process.env, PATH: `${FIXTURES}${delimiter}${process.env.PATH}`, FAKE_DOCKER_LOG: log };
  if (fail) env.FAKE_DOCKER_FAIL = fail;
  const result = spawnSync(CI, ['queue', 'repro', '--config', configFile, file], { encoding: 'utf8', env });
  const output = result.stdout + result.stderr;
  const run = /the repro runs in (\S+)/.exec(output)?.[1];
  const runs = (await readFile(log, 'utf8')).split('\n').filter(Boolean);
  if (run) await rm(run, { recursive: true, force: true });
  return { code: result.status, output, runs, run };
}

/** Writes `value` as a record file beside the others; resolves to its path. */
async function recordAt(name, value) {
  const file = join(setup.dir, `${name}.json`);
  await writeFile(file, JSON.stringify(value));
  return file;
}

test('the record the repro tests reproduces: alpha is a merge, beta its requested commit', () => {
  const [alpha, beta] = record.repos;
  assert.equal(record.verdict, 'pass');
  assert.notEqual(alpha.candidate, alpha.requested);
  assert.notEqual(alpha.candidate, alpha.base);
  assert.equal(beta.candidate, beta.requested);
});

test('the repro runs each repo gate in the recorded image, on the recorded tree and base, in repos order', async () => {
  const { code, output, runs, run } = await repro(recordFile);
  assert.equal(code, 0, output);
  assert.match(run, /ci-cd-repro-01JF0000000000000000000001-[^/]{6}$/);
  assert.deepEqual(
    runs,
    record.repos.map(({ name, tree, base }) => `${name} ${record.image} ${tree} ${base}`),
  );
  assert.match(output, /fake docker: gate of alpha: pass/);
  assert.ok(
    output.includes(`job ${record.job}: the repro's verdict is pass; artifacts in ${join(run, 'artifacts')}`),
    output,
  );
});

test('the repro exits 1 with verdict fail when a repo gate fails', async () => {
  const { code, output, runs } = await repro(recordFile, { fail: 'beta' });
  assert.equal(code, 1, output);
  assert.equal(runs.length, 2);
  assert.match(output, /the repro's verdict is fail;/);
});

test('the repro of a rejected record stops: the job ran no gate', async () => {
  const rejected = {
    ...record,
    verdict: 'rejected',
    error: 'the request is not valid',
    image: null,
    artifacts: null,
    repos: record.repos.map(({ name, requested }) => ({
      name,
      requested,
      base: null,
      candidate: null,
      tree: null,
      gate: null,
    })),
  };
  const { code, output, runs, run } = await repro(await recordAt('rejected', rejected));
  assert.equal(code, 1);
  assert.match(output, /ran no gate/);
  assert.deepEqual(runs, []);
  assert.equal(run, undefined);
});

test('the repro of a record whose repo has no candidate (a merge conflict) stops: the job ran no gate', async () => {
  const [alpha, beta] = record.repos;
  const conflict = {
    ...record,
    verdict: 'fail',
    error: 'alpha: the merge with main conflicts in a.txt',
    image: null,
    artifacts: null,
    repos: [
      { ...alpha, candidate: null, tree: null, gate: null },
      { ...beta, gate: null },
    ],
  };
  const { code, output, runs } = await repro(await recordAt('conflict', conflict));
  assert.equal(code, 1);
  assert.match(output, /ran no gate.*alpha has no candidate/);
  assert.deepEqual(runs, []);
});

test('the repro of a repo whose candidate is its base (main already contained the commit) runs on the base', async () => {
  const [alpha, beta] = record.repos;
  const remote = setup.remote('alpha');
  const contained = {
    ...alpha,
    requested: git(['rev-parse', `${alpha.base}^`], remote),
    candidate: alpha.base,
    tree: git(['rev-parse', `${alpha.base}^{tree}`], remote),
  };
  const { code, output, runs } = await repro(await recordAt('contained', { ...record, repos: [contained, beta] }));
  assert.equal(code, 0, output);
  assert.deepEqual(runs, [
    `alpha ${record.image} ${contained.tree} ${alpha.base}`,
    `beta ${record.image} ${beta.tree} ${beta.base}`,
  ]);
});

// --vm (F-203 Design §5): a repro request, and the queue's repro job. The
// reproduced job is a landing, whose alpha candidate is a merge; the landing
// moved each main, so main is no longer the recorded base.
const LANDING = { kind: 'landing', repos: ['alpha', 'beta'] };

let vm;
let vmConfigFile;
/** @type {import('../../lib/queue/records.mjs').QueueRecord} */
let landed;
before(async () => {
  vm = await createRemotes(['alpha', 'beta']);
  vmConfigFile = join(vm.dir, 'config.json');
  await writeFile(vmConfigFile, JSON.stringify(vm.config));
  const id = jobId(1);
  vm.pushRequest('alpha', id, LANDING, { files: { 'a.txt': 'requested\n' } });
  vm.pushRequest('beta', id, LANDING);
  vm.advanceMain('alpha', { 'b.txt': 'landed\n' });
  await vm.pollOnce();
  landed = await vm.record(id);
});
after(() => vm.cleanup());

/** Runs `bin/ci queue repro --vm` on the record file `file`; resolves to its exit code, its output and the new job ID. */
function reproVm(file) {
  const result = spawnSync(CI, ['queue', 'repro', '--config', vmConfigFile, '--vm', file], { encoding: 'utf8' });
  const output = result.stdout + result.stderr;
  return { code: result.status, output, id: /^queued repro job (\S+) of job /m.exec(output)?.[1] };
}

/** The record of `id` in the vm setting, checked against the record schema. */
async function vmRecord(id) {
  const value = await vm.record(id);
  assert.ok(value, `job ${id} has a record`);
  assert.deepEqual(await validateQueueRecord(value), []);
  return value;
}

/** The provider's create calls. */
const creates = (provider) => provider.calls.filter(([name]) => name === 'create');

/**
 * Pushes the request `request` as the job `id` to each repo of `commits`
 * (repo → commit) of the setting `on`, as a client that is not the repro
 * command does.
 */
function pushTag(id, request, commits, on = vm) {
  for (const [name, commit] of Object.entries(commits)) {
    const remote = on.remote(name);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'tag', '-a', '-m', JSON.stringify(request), 'r', commit], remote);
    git(['update-ref', `refs/queue/${id}`, 'refs/tags/r'], remote);
    git(['tag', '-d', 'r'], remote);
  }
}

/** Each repo's recorded `requested` commit of the landed job, by repo. */
const requestedOf = (record) => Object.fromEntries(record.repos.map(({ name, requested }) => [name, requested]));

test('the record the --vm tests reproduce: a landing that landed, whose alpha candidate is a merge', () => {
  const [alpha] = landed.repos;
  assert.equal(landed.verdict, 'pass');
  assert.equal(landed.landing.state, 'landed');
  assert.notEqual(alpha.candidate, alpha.base);
  assert.notEqual(alpha.candidate, alpha.requested);
  assert.equal(git(['rev-parse', 'main'], vm.remote('alpha')), alpha.candidate);
});

test("--vm pushes a repro request on each repo's requested commit, prints the new job ID and exits 0", async () => {
  const { code, output, id } = reproVm(join(vm.config.records_dir, `${landed.job}.json`));
  assert.equal(code, 0, output);
  assert.match(id, JOB_ID);
  assert.equal(output, `queued repro job ${id} of job ${landed.job}\n`);
  for (const { name, requested } of landed.repos) {
    const remote = vm.remote(name);
    assert.deepEqual(vm.queueRefs(name), [id]);
    assert.equal(git(['cat-file', '-t', `refs/queue/${id}`], remote), 'tag');
    assert.equal(git(['rev-parse', `refs/queue/${id}^{commit}`], remote), requested);
    assert.equal(
      git(['for-each-ref', '--format=%(contents)', `refs/queue/${id}`], remote),
      `{"kind":"repro","repos":["alpha","beta"],"reproduces":"${landed.job}"}`,
    );
  }

  // The next poll runs it on one VM with the record's image, not job.image,
  // on the recorded candidates, and lands nothing.
  const mains = landed.repos.map(({ name }) => git(['rev-parse', 'main'], vm.remote(name)));
  const image = `${vm.config.job.image.split('@')[0]}@sha256:${'f'.repeat(64)}`;
  const provider = createFakeProvider();
  await vm.pollOnce({ job: { ...vm.config.job, image } }, provider);
  const value = await vmRecord(id);
  assert.equal(value.kind, 'repro');
  assert.equal(value.reproduces, landed.job);
  assert.equal(value.verdict, 'pass');
  assert.equal(value.image, landed.image);
  assert.notEqual(value.image, image);
  assert.equal(value.reused_from, null);
  assert.equal(value.landing, null);
  assert.deepEqual(
    value.repos.map(({ name, requested, base, candidate, tree }) => ({ name, requested, base, candidate, tree })),
    landed.repos.map(({ name, requested, base, candidate, tree }) => ({ name, requested, base, candidate, tree })),
  );
  assert.deepEqual(creates(provider), [['create', vm.config.job.size]]);
  const gates = provider.calls.filter(([name, , command]) => name === 'run' && / ci gate /.test(command));
  assert.deepEqual(
    gates.map(([, , command]) => command.split(' ').at(-5)),
    [landed.image, landed.image],
  );
  assert.deepEqual(
    landed.repos.map(({ name }) => git(['rev-parse', 'main'], vm.remote(name))),
    mains,
  );
  assert.deepEqual(vm.queueRefs('alpha'), []);
  assert.deepEqual(vm.queueRefs('beta'), []);

  // On the VM, each repo's origin/main is the record's base, and HEAD is the candidate.
  const work = join(vm.dir, 'vm-disk');
  for (const { name, base, candidate, tree } of landed.repos) {
    await mkdir(join(work, 'work'), { recursive: true });
    await writeFile(join(work, 'work', `${name}.bundle`), provider.disks.get('vm-1').get(`/work/${name}.bundle`));
    const [, , clone] = provider.calls.find(
      ([call, , command]) => call === 'run' && command.startsWith(`git clone -q /work/${name}.bundle `),
    );
    execFileSync('sh', ['-c', clone.replaceAll('/work/', `${join(work, 'work')}/`)]);
    const checkout = join(work, 'work', name);
    assert.equal(git(['rev-parse', 'refs/remotes/origin/main'], checkout), base);
    assert.notEqual(base, git(['rev-parse', 'main'], vm.remote(name)));
    assert.equal(git(['rev-parse', 'HEAD'], checkout), candidate);
    assert.equal(git(['rev-parse', 'HEAD^{tree}'], checkout), tree);
  }
});

test('a repro job reuses no pass: it starts a VM though a passing record has the same image and trees', async () => {
  const { id } = reproVm(join(vm.config.records_dir, `${landed.job}.json`));
  const provider = createFakeProvider();
  await vm.pollOnce({}, provider);
  const value = await vmRecord(id);
  assert.equal(value.verdict, 'pass');
  assert.equal(value.image, vm.config.job.image);
  assert.equal(value.reused_from, null);
  assert.deepEqual(creates(provider), [['create', vm.config.job.size]]);
});

test('--vm of a record that ran no gate stops and pushes no request', async () => {
  const rejected = { ...landed, verdict: 'rejected', image: null, artifacts: null, landing: null };
  const file = join(vm.dir, 'rejected.json');
  await writeFile(file, JSON.stringify(rejected));
  const { code, output } = reproVm(file);
  assert.equal(code, 1);
  assert.match(output, /ran no gate, so there is nothing to reproduce: the record has no image/);
  assert.deepEqual(vm.queueRefs('alpha'), []);
});

test('emptySourceRecordCannotReproduce: a record with no gate result or no repos stops the repro, --vm and the repro job', async () => {
  const noGate = {
    ...landed,
    job: jobId(52),
    verdict: 'error',
    error: 'the VM failed before the gate',
    repos: landed.repos.map((repo) => ({ ...repo, gate: null })),
    landing: null,
  };
  const empty = { ...landed, job: jobId(53), repos: [], landing: null };
  const cases = [
    [noGate, 'no repo has a gate result', jobId(65)],
    [empty, 'the record has no repos', jobId(66)],
  ];
  for (const [value, why, id] of cases) {
    assert.deepEqual(await validateQueueRecord(value), [], why);
    const file = join(vm.config.records_dir, `${value.job}.json`);
    await writeFile(file, JSON.stringify(value));
    const error = `job ${value.job} ran no gate, so there is nothing to reproduce: ${why} (verdict ${value.verdict})`;

    const local = await repro(file);
    assert.equal(local.code, 1, why);
    assert.ok(local.output.includes(error), local.output);
    assert.deepEqual(local.runs, [], why);
    assert.equal(local.run, undefined, why);

    const sent = reproVm(file);
    assert.equal(sent.code, 1, why);
    assert.ok(sent.output.includes(error), sent.output);
    assert.deepEqual(vm.queueRefs('alpha'), [], why);
    assert.deepEqual(vm.queueRefs('beta'), [], why);
  }
  for (const [value, , id] of cases) {
    pushTag(id, { kind: 'repro', repos: ['alpha', 'beta'], reproduces: value.job }, requestedOf(landed));
  }
  const provider = createFakeProvider();
  await vm.pollOnce({}, provider);
  for (const [value, why, id] of cases) {
    const record = await vmRecord(id);
    assert.equal(record.verdict, 'error', why);
    assert.equal(
      record.error,
      `job ${value.job} ran no gate, so there is nothing to reproduce: ${why} (verdict ${value.verdict})`,
    );
  }
  assert.deepEqual(creates(provider), []);
  assert.deepEqual(vm.queueRefs('alpha'), []);
});

test('a repro request ends with verdict error and says why: no record, no gate, other repos, other commits', async () => {
  const noGate = jobId(50);
  await writeFile(
    join(vm.config.records_dir, `${noGate}.json`),
    JSON.stringify({ ...landed, job: noGate, verdict: 'rejected', image: null, artifacts: null, landing: null }),
  );
  const requested = requestedOf(landed);
  const mains = {
    alpha: git(['rev-parse', 'main'], vm.remote('alpha')),
    beta: git(['rev-parse', 'main'], vm.remote('beta')),
  };
  const cases = [
    [
      jobId(61),
      { reproduces: jobId(49) },
      requested,
      `job ${jobId(49)}: queue record not found: ${join(vm.config.records_dir, `${jobId(49)}.json`)}`,
    ],
    [
      jobId(62),
      { reproduces: noGate },
      requested,
      `job ${noGate} ran no gate, so there is nothing to reproduce: the record has no image (verdict rejected)`,
    ],
    [
      jobId(63),
      { reproduces: landed.job, repos: ['alpha'] },
      { alpha: requested.alpha },
      `the request's repos are alpha, and job ${landed.job}'s are alpha, beta`,
    ],
    [
      jobId(64),
      { reproduces: landed.job },
      mains,
      `alpha: the request names ${mains.alpha}, and job ${landed.job}'s record ${requested.alpha}`,
    ],
  ];
  for (const [id, fields, commits] of cases) {
    pushTag(id, { kind: 'repro', repos: Object.keys(commits), ...fields }, commits);
  }
  const provider = createFakeProvider();
  await vm.pollOnce({}, provider);
  for (const [id, fields, , error] of cases) {
    const value = await vmRecord(id);
    assert.equal(value.verdict, 'error', id);
    assert.equal(value.error, error);
    assert.equal(value.kind, 'repro');
    assert.equal(value.reproduces, fields.reproduces);
    assert.equal(value.image, null);
    assert.equal(value.artifacts, null);
  }
  assert.deepEqual(creates(provider), []);
  assert.deepEqual(vm.queueRefs('alpha'), []);
});

test('malformedStoredRecordEndsReproJob: a stored record that is not JSON or not a queue record ends the repro job with verdict error', async () => {
  // [the stored record's shape, its text, the start of the error from the record's path]
  const cases = [
    ['not JSON', '{', (path) => `Malformed JSON in ${path}: `],
    ['repos null', JSON.stringify({ ...landed, repos: null }), (path) => `${path} is not a queue record:\n- repos: `],
    ['JSON null', 'null', (path) => `${path} is not a queue record:\n- `],
    [
      'no schema',
      JSON.stringify({ ...landed, schema: undefined }),
      (path) => `${path} is not a queue record:\n- schema: is required`,
    ],
  ];
  const files = [];
  try {
    for (const [index, [, text]] of cases.entries()) {
      const source = jobId(80 + index);
      const file = join(vm.config.records_dir, `${source}.json`);
      files.push(file);
      await writeFile(file, text);
      pushTag(jobId(90 + index), { kind: 'repro', repos: ['alpha', 'beta'], reproduces: source }, requestedOf(landed));
    }
    const provider = createFakeProvider();
    await vm.pollOnce({}, provider);
    for (const [index, [shape, , start]] of cases.entries()) {
      const value = await vmRecord(jobId(90 + index));
      assert.equal(value.verdict, 'error', shape);
      assert.ok(value.error.startsWith(`job ${jobId(80 + index)}: ${start(files[index])}`), `${shape}: ${value.error}`);
    }
    assert.deepEqual(creates(provider), []);
    assert.deepEqual(vm.queueRefs('alpha'), []);
    assert.deepEqual(vm.queueRefs('beta'), []);
  } finally {
    // Later tests read every record of records_dir.
    for (const file of files) await rm(file, { force: true });
  }
});

test("a repro request whose job's candidate ref is gone or names another commit ends with verdict error", async () => {
  const ref = `refs/candidates/${landed.job}`;
  const [alpha, beta] = landed.repos;
  const betaClone = join(vm.config.work_dir, 'repos', 'beta.git');
  const alphaClone = join(vm.config.work_dir, 'repos', 'alpha.git');

  git(['update-ref', '-d', ref], betaClone);
  const gone = jobId(71);
  pushTag(gone, { kind: 'repro', repos: ['alpha', 'beta'], reproduces: landed.job }, requestedOf(landed));
  await vm.pollOnce();
  assert.equal((await vmRecord(gone)).error, `beta: ${ref} is gone from the queue's bare clone`);
  git(['update-ref', ref, beta.candidate], betaClone);

  git(['update-ref', ref, alpha.base], alphaClone);
  const moved = jobId(72);
  pushTag(moved, { kind: 'repro', repos: ['alpha', 'beta'], reproduces: landed.job }, requestedOf(landed));
  const provider = createFakeProvider();
  await vm.pollOnce({}, provider);
  const value = await vmRecord(moved);
  assert.equal(value.verdict, 'error');
  assert.equal(value.error, `alpha: ${ref} names ${alpha.base}, not the record's ${alpha.candidate}`);
  assert.deepEqual(creates(provider), []);
  git(['update-ref', ref, alpha.candidate], alphaClone);
});

test('reproRejectsRecordIdentityAndTreeMismatch: a stored record of another job, or with another tree than its candidate, ends the repro job with verdict error', async () => {
  const [alpha] = landed.repos;
  const otherTree = git(['rev-parse', `${alpha.base}^{tree}`], vm.remote('alpha'));
  assert.notEqual(otherTree, alpha.tree);
  // [label, the source job, its stored record, the error]; each source's candidate refs name the landed candidates.
  const cases = [
    [
      'repro_rejects_record_with_wrong_job_id',
      jobId(110),
      landed,
      `job ${jobId(110)}: its record names job ${landed.job}`,
    ],
    [
      'a recorded tree that is not the candidate tree',
      jobId(111),
      {
        ...landed,
        job: jobId(111),
        repos: landed.repos.map((repo) => (repo.name === 'alpha' ? { ...repo, tree: otherTree } : repo)),
      },
      `alpha: refs/candidates/${jobId(111)}'s tree is ${alpha.tree}, not the record's ${otherTree}`,
    ],
  ];
  const files = [];
  try {
    for (const [index, [, source, stored]] of cases.entries()) {
      const file = join(vm.config.records_dir, `${source}.json`);
      files.push(file);
      await writeFile(file, JSON.stringify(stored));
      for (const { name, candidate } of landed.repos) {
        git(['update-ref', `refs/candidates/${source}`, candidate], join(vm.config.work_dir, 'repos', `${name}.git`));
      }
      pushTag(jobId(120 + index), { kind: 'repro', repos: ['alpha', 'beta'], reproduces: source }, requestedOf(landed));
    }
    const provider = createFakeProvider();
    await vm.pollOnce({}, provider);
    for (const [index, [label, source, , error]] of cases.entries()) {
      const value = await vmRecord(jobId(120 + index));
      assert.equal(value.verdict, 'error', label);
      assert.equal(value.reproduces, source, label);
      assert.equal(value.error, error, label);
    }
    assert.deepEqual(creates(provider), []);
    assert.deepEqual(vm.queueRefs('alpha'), []);
    assert.deepEqual(vm.queueRefs('beta'), []);
  } finally {
    // Later tests read every record of records_dir.
    for (const file of files) await rm(file, { force: true });
  }
});

test('reproBundleContainsBaseAfterMainRewrite: after main is rewritten, the VM clone of each candidate shape has its recorded base', async () => {
  const one = await createRemotes(['alpha']);
  try {
    const remote = one.remote('alpha');
    const testOnly = { kind: 'test-only', repos: ['alpha'] };
    const start = git(['rev-parse', 'main'], remote);
    await one.pollOnce();
    // A commit on top of main: the candidate is the requested commit.
    one.pushRequest('alpha', jobId(1), testOnly, { files: { 'ff.txt': 'ff\n' } });
    await one.pollOnce();
    // A commit main already contains: the candidate is the base (Decision B3).
    pushTag(jobId(2), testOnly, { alpha: start }, one);
    await one.pollOnce();
    // A commit on an older main: the candidate is a merge.
    one.pushRequest('alpha', jobId(3), testOnly, { files: { 'merge.txt': 'merge\n' } });
    one.advanceMain('alpha', { 'main.txt': 'main\n' });
    await one.pollOnce();
    // Two direct pushes: the first commit's audit candidate comes before its base.
    const first = one.advanceMain('alpha', { 'one.txt': '1\n' });
    one.advanceMain('alpha', { 'two.txt': '2\n' });
    await one.pollOnce();

    const records = await readRecords(one.config.records_dir);
    const audited = records.find(({ kind, repos }) => kind === 'audit' && repos[0].requested === first);
    const ancestor = (older, newer) =>
      spawnSync('git', ['merge-base', '--is-ancestor', older, newer], { cwd: remote }).status === 0;
    // [the candidate shape, the reproduced record, what makes the shape]
    const cases = [
      [
        'fast forward',
        await one.record(jobId(1)),
        ({ requested, candidate, base }) => candidate === requested && candidate !== base,
      ],
      ['main contains the commit', await one.record(jobId(2)), ({ candidate, base }) => candidate === base],
      ['merge', await one.record(jobId(3)), ({ requested, candidate, base }) => ![requested, base].includes(candidate)],
      [
        'repro_vm_keeps_recorded_audit_base_after_main_rewrite',
        audited,
        ({ candidate, base }) => candidate !== base && ancestor(candidate, base),
      ],
    ];
    // main is rewritten to its first commit: no base but the first is on main now.
    git(['update-ref', 'refs/heads/main', start], remote);

    for (const [index, [shape, source, holds]] of cases.entries()) {
      assert.equal(source.verdict, 'pass', shape);
      const [repo] = source.repos;
      assert.ok(holds(repo), `${shape}: ${JSON.stringify(repo)}`);
      const id = jobId(20 + index);
      pushTag(id, { kind: 'repro', repos: ['alpha'], reproduces: source.job }, { alpha: repo.requested }, one);
      const provider = createFakeProvider();
      await one.pollOnce({}, provider);
      assert.equal((await one.record(id)).verdict, 'pass', shape);

      const work = join(one.dir, `vm-disk-${index}`, 'work');
      await mkdir(work, { recursive: true });
      await writeFile(join(work, 'alpha.bundle'), provider.disks.get('vm-1').get('/work/alpha.bundle'));
      const [, , clone] = provider.calls.find(
        ([call, , command]) => call === 'run' && command.startsWith('git clone -q /work/alpha.bundle '),
      );
      const replayed = spawnSync('sh', ['-c', clone.replaceAll('/work/', `${work}/`)], { encoding: 'utf8' });
      assert.equal(replayed.status, 0, `${shape}: ${replayed.stderr}`);
      const checkout = join(work, 'alpha');
      assert.equal(git(['rev-parse', 'refs/remotes/origin/main'], checkout), repo.base, shape);
      assert.equal(git(['rev-parse', 'HEAD'], checkout), repo.candidate, shape);
    }
  } finally {
    await one.cleanup();
  }
});

test('requestReproReportsUncertainPushOutcome: a failed send names the job, the repos it reached, and the repo whose push may have succeeded', async () => {
  const real = createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 });
  const inBeta = (cwd) => cwd?.endsWith('beta.git');
  const pushTo = (repo) => (args, cwd) => args[0] === 'push' && inBeta(cwd) === (repo === 'beta');
  // fails: the git call that fails; accepted: git runs it before the failure
  // (the remote took the push, and its reply was lost); says: the error's
  // text after the job ID, or null when it names no job; holds: the repos
  // that hold the request afterwards; locked: the run directory cannot be removed.
  const uncertain = (reached) =>
    `the request ${reached}. If it is in every repo (alpha, beta), the queue runs the job; if not, the queue rejects it after request_timeout_minutes (${setup.config.request_timeout_minutes}): `;
  const cases = [
    { what: 'the first fetch', fails: (args, cwd) => args[0] === 'fetch' && !inBeta(cwd), says: null, holds: [] },
    {
      what: 'the first push, refused',
      fails: pushTo('alpha'),
      says: uncertain('reached no repo for certain, and may have reached alpha'),
      holds: [],
    },
    {
      what: 'the first push, accepted',
      fails: pushTo('alpha'),
      accepted: true,
      says: uncertain('reached no repo for certain, and may have reached alpha'),
      holds: ['alpha'],
    },
    {
      what: 'the second fetch',
      fails: (args, cwd) => args[0] === 'fetch' && inBeta(cwd),
      says: uncertain('reached alpha'),
      holds: ['alpha'],
    },
    {
      what: 'the second tag',
      fails: (args, cwd) => args.includes('-a') && inBeta(cwd),
      says: uncertain('reached alpha, and may have reached beta'),
      holds: ['alpha'],
    },
    {
      what: 'the second push, refused',
      fails: pushTo('beta'),
      says: uncertain('reached alpha, and may have reached beta'),
      holds: ['alpha'],
    },
    {
      what: 'the second push, accepted',
      fails: pushTo('beta'),
      accepted: true,
      says: uncertain('reached alpha, and may have reached beta'),
      holds: ['alpha', 'beta'],
    },
    {
      what: 'the second push, refused, and the removal of the run directory',
      fails: pushTo('beta'),
      says: uncertain('reached alpha, and may have reached beta'),
      holds: ['alpha'],
      locked: true,
    },
  ];
  for (const { what, fails, accepted, says, holds, locked } of cases) {
    let run;
    const failing = async (args, options = {}) => {
      if (options.cwd?.endsWith('.git')) run = join(options.cwd, '..', '..');
      if (!fails(args, options.cwd)) return real(args, options);
      if (accepted) await real(args, options);
      if (locked) await chmod(run, 0o000);
      return { ok: false, code: 1, timedOut: false, stdout: '', stderr: 'injected failure' };
    };
    const before = { alpha: setup.queueRefs('alpha'), beta: setup.queueRefs('beta') };
    const lines = [];
    const error = await requestRepro({
      config: setup.config,
      record,
      git: failing,
      log: (line) => lines.push(line),
    }).then(
      () => assert.fail(`${what}: requestRepro resolved`),
      (caught) => caught,
    );
    if (locked) {
      await chmod(run, 0o700);
      await rm(run, { recursive: true, force: true });
    }
    const added = (name) => setup.queueRefs(name).filter((id) => !before[name].includes(id));
    const id = /^repro job (\S+): /.exec(error.message)?.[1];
    assert.match(error.message, /injected failure$/, what);
    if (says === null) {
      assert.equal(id, undefined, `${what}: ${error.message}`);
    } else {
      assert.match(id, JOB_ID, what);
      assert.ok(error.message.startsWith(`repro job ${id}: ${says}`), `${what}: ${error.message}`);
    }
    for (const name of ['alpha', 'beta']) {
      assert.deepEqual(added(name), holds.includes(name) ? [id] : [], `${what}: ${name}`);
      // Later tests poll the remotes: a request left behind would become a job.
      for (const left of added(name)) git(['update-ref', '-d', `refs/queue/${left}`], setup.remote(name));
    }
    if (locked) {
      assert.equal(lines.length, 1, what);
      assert.ok(lines[0].startsWith(`could not remove the run directory ${run}: EACCES`), `${what}: ${lines[0]}`);
    } else {
      assert.deepEqual(lines, [], what);
      await assert.rejects(access(run), { code: 'ENOENT' }, what);
    }
  }
});

test('the repro stops and names the repo when the rebuilt tree is not the record tree', async () => {
  const [alpha, beta] = record.repos;
  const other = git(['rev-parse', `${alpha.base}^{tree}`], setup.remote('alpha'));
  const changed = { ...record, repos: [alpha, { ...beta, tree: other }] };
  const { code, output, runs } = await repro(await recordAt('tree', changed));
  assert.equal(code, 1);
  assert.match(output, new RegExp(`beta: the rebuilt candidate's tree is ${beta.tree}, not the record's ${other}`));
  assert.deepEqual(runs, []);
});
