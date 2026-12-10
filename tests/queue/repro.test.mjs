// bin/ci queue repro on the machine where it runs (F-203 Design §4), with the
// fake docker of fixtures/docker first on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('the repro stops and names the repo when the rebuilt tree is not the record tree', async () => {
  const [alpha, beta] = record.repos;
  const other = git(['rev-parse', `${alpha.base}^{tree}`], setup.remote('alpha'));
  const changed = { ...record, repos: [alpha, { ...beta, tree: other }] };
  const { code, output, runs } = await repro(await recordAt('tree', changed));
  assert.equal(code, 1);
  assert.match(output, new RegExp(`beta: the rebuilt candidate's tree is ${beta.tree}, not the record's ${other}`));
  assert.deepEqual(runs, []);
});
