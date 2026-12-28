import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { startQueue } from '../../lib/queue/cli.mjs';
import { jobRecord, recordPath, writeJsonAtomic } from '../../lib/queue/records.mjs';
import { DAY_MS } from '../../lib/time.mjs';
import { createFakeProvider } from './fake-provider.mjs';
import { createRemotes, jobId, withoutAuditStarts } from './helpers.mjs';

const CI = fileURLToPath(new URL('../../bin/ci', import.meta.url));
const CONFIG_FILE = fileURLToPath(new URL('./fixtures/config.json', import.meta.url));
const EXAMPLE = JSON.parse(await readFile(CONFIG_FILE, 'utf8'));

let dir;
let remotes;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ci-cd-queue-cli-'));
  remotes = await createRemotes(['alpha']);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
  await remotes.cleanup();
});

function ci(...args) {
  const result = spawnSync(CI, args, { encoding: 'utf8' });
  return { code: result.status, output: result.stdout + result.stderr };
}

test('--once sweeps the leaked VMs, runs one poll and ends with no VM left', async () => {
  const provider = createFakeProvider({ leaked: ['old-1'] });
  const lines = [];
  const queue = startQueue({ config: remotes.config, provider, once: true, log: (line) => lines.push(line) });
  await queue.finished;
  assert.equal(provider.vms.size, 0);
  assert.deepEqual(provider.calls, [['list'], ['destroy', 'old-1']]);
  assert.deepEqual(withoutAuditStarts(lines), ['destroying VM old-1: no job owns it']);
});

test('a stop ends a queue that waits for its next poll', async () => {
  const provider = createFakeProvider();
  const queue = startQueue({ config: remotes.config, provider, log: () => {} });
  const started = Date.now();
  await queue.stop();
  await queue.finished;
  assert.ok(Date.now() - started < EXAMPLE.poll_seconds * 1000);
});

// Waits up to 5 s for the record of the job `id`.
async function recordOf(id) {
  for (let waited = 0; waited < 5000; waited += 20) {
    const record = await remotes.record(id);
    if (record) return record;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`no record of job ${id} after 5 s`);
}

test('a create that never ends does not stop the poll loop', async () => {
  const provider = createFakeProvider();
  // The first create makes and tags vm-1, and never ends.
  let createStarted;
  const created = new Promise((resolve) => {
    createStarted = resolve;
  });
  const create = provider.create;
  provider.create = (size) => {
    create(size);
    createStarted();
    return new Promise(() => {});
  };
  // Each poll sweeps, and each sweep after the create waits for it until the
  // job's limit of 10 minutes ends the wait.
  const config = {
    ...remotes.config,
    poll_seconds: 0.02,
    sweep_minutes: 0.0001,
    job: { ...remotes.config.job, timeout_minutes: 10 },
  };
  remotes.pushRequest('alpha', jobId(1), { kind: 'test-only', repos: ['alpha'] });
  const queue = startQueue({ config, provider, log: () => {} });
  try {
    await created;
    // A later poll still reads a new request and rejects it, while the job
    // still waits for its VM.
    remotes.pushRequest('alpha', jobId(2), { kind: 'test-only' });
    assert.equal((await recordOf(jobId(2))).verdict, 'rejected');
    assert.equal(await remotes.record(jobId(1)), null);
  } finally {
    await queue.stop();
  }
});

test('a --once run whose only job waits for a VM slot past its limit ends with the job record', () => {
  const helpers = new URL('./helpers.mjs', import.meta.url).href;
  const fake = new URL('./fake-provider.mjs', import.meta.url).href;
  const cli = new URL('../../lib/queue/cli.mjs', import.meta.url).href;
  // A process of its own, so that nothing else keeps it alive. The only slot
  // goes to a leaked VM that the sweep cannot destroy.
  const script = `
    import { createRemotes, jobId } from '${helpers}';
    import { createFakeProvider } from '${fake}';
    import { startQueue } from '${cli}';
    const setup = await createRemotes(['alpha']);
    setup.pushRequest('alpha', jobId(1), { kind: 'test-only', repos: ['alpha'] });
    const provider = createFakeProvider({ maxVms: 1, leaked: ['old-1'] });
    provider.destroy = async () => { throw new Error('the provider is down'); };
    const config = { ...setup.config, job: { ...setup.config.job, timeout_minutes: 0.005 } };
    await startQueue({ config, provider, once: true, log: () => {} }).finished;
    console.log((await setup.record(jobId(1))).verdict);
    await setup.cleanup();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'error\n');
});

test('bin/ci queue --help prints the queue usage', () => {
  const { code, output } = ci('queue', '--help');
  assert.equal(code, 0);
  const usage =
    'Usage:\n  bin/ci queue serve --config <path> [--once]\n  bin/ci queue repro --config <path> [--vm] <record>\n';
  assert.equal(output, usage);
});

test('bin/ci help names the queue commands', () => {
  const { output } = ci('help');
  assert.match(output, /^ {2}bin\/ci queue serve --config <path> \[--once\]$/m);
  assert.match(output, /^ {2}bin\/ci queue repro --config <path> \[--vm\] <record>$/m);
});

test('bin/ci queue serve refuses a config that leaves out a key, and names it', async () => {
  const config = structuredClone(EXAMPLE);
  delete config.sweep_minutes;
  const path = join(dir, 'no-sweep.json');
  await writeFile(path, JSON.stringify(config));
  const { code, output } = ci('queue', 'serve', '--config', path, '--once');
  assert.equal(code, 1);
  assert.match(output, /^- sweep_minutes: is required/m);
});

test('bin/ci queue serve refuses a config without artifacts_retention_days or its pass or fail, and names the key', async () => {
  for (const path of [
    ['artifacts_retention_days'],
    ['artifacts_retention_days', 'pass'],
    ['artifacts_retention_days', 'fail'],
  ]) {
    const config = structuredClone(EXAMPLE);
    const parent = path.slice(0, -1).reduce((object, key) => object[key], config);
    delete parent[path.at(-1)];
    const file = join(dir, `no-${path.join('-')}.json`);
    await writeFile(file, JSON.stringify(config));
    const { code, output } = ci('queue', 'serve', '--config', file, '--once');
    assert.equal(code, 1);
    assert.match(output, new RegExp(`^- ${RegExp.escape(path.join('.'))}: is required`, 'm'));
  }
});

test('a poll removes the artifacts of a record past its retention period and keeps the record', async () => {
  const id = jobId(90);
  const finished = new Date(Date.now() - (EXAMPLE.artifacts_retention_days.pass + 1) * DAY_MS);
  const record = jobRecord({ job: id, kind: 'test-only', verdict: 'pass', started: finished, finished, repos: [] });
  await writeJsonAtomic(recordPath(remotes.config.records_dir, id), record);
  await mkdir(join(remotes.config.artifacts_dir, id), { recursive: true });
  const lines = [];
  await startQueue({
    config: remotes.config,
    provider: createFakeProvider(),
    once: true,
    log: (line) => lines.push(line),
  }).finished;
  assert.ok(lines.includes(`job ${id}: removed its artifacts, 8 days after the job finished`), lines.join('\n'));
  assert.ok(!(await readdir(remotes.config.artifacts_dir)).includes(id));
  assert.ok(await remotes.record(id));
});

test('bin/ci queue serve stops on an unknown provider kind and names the known kinds', () => {
  const { code, output } = ci('queue', 'serve', '--config', CONFIG_FILE, '--once');
  assert.equal(code, 1);
  assert.equal(output, "ci-cd: unknown provider.kind 'example'; known kinds: (none)\n");
});

test('bin/ci queue serve needs --config and knows no other option', () => {
  assert.match(ci('queue', 'serve').output, /queue serve requires --config/);
  assert.match(ci('queue', 'serve', '--config', CONFIG_FILE, '--vm').output, /Unknown option: --vm/);
  assert.match(ci('queue', 'serve', '--config', CONFIG_FILE, '--target', 'x').output, /Unknown option: --target/);
  assert.match(ci('queue', 'start').output, /Unknown queue command: start/);
});

test('bin/ci queue repro needs --config and one record, and takes no --once', () => {
  const repro = (...args) => ci('queue', 'repro', ...args).output;
  assert.match(repro('r.json'), /queue repro requires --config/);
  assert.match(repro('--config', CONFIG_FILE), /queue repro requires a record/);
  assert.match(repro('--config', CONFIG_FILE, '--once', 'r.json'), /Unknown option: --once/);
  assert.match(repro('--config', CONFIG_FILE, 'a.json', 'b.json'), /Unknown argument: b\.json/);
  assert.match(repro('--config', CONFIG_FILE, 'missing.json'), /queue record not found: missing\.json/);
});
