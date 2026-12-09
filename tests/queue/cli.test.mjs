import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { startQueue } from '../../lib/queue/cli.mjs';
import { createFakeProvider } from './fake-provider.mjs';
import { createRemotes } from './helpers.mjs';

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
  assert.deepEqual(lines, ['destroying VM old-1: no job owns it']);
});

test('a stop ends a queue that waits for its next poll', async () => {
  const provider = createFakeProvider();
  const queue = startQueue({ config: remotes.config, provider, log: () => {} });
  const started = Date.now();
  await queue.stop();
  await queue.finished;
  assert.ok(Date.now() - started < EXAMPLE.poll_seconds * 1000);
});

test('bin/ci queue --help prints the queue usage', () => {
  const { code, output } = ci('queue', '--help');
  assert.equal(code, 0);
  assert.equal(output, 'Usage:\n  bin/ci queue serve --config <path> [--once]\n');
});

test('bin/ci help names the queue command', () => {
  assert.match(ci('help').output, /bin\/ci queue serve --config <path> \[--once\]/);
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

test('bin/ci queue serve stops on an unknown provider kind and names the known kinds', () => {
  const { code, output } = ci('queue', 'serve', '--config', CONFIG_FILE, '--once');
  assert.equal(code, 1);
  assert.equal(output, "ci-cd: unknown provider.kind 'example'; known kinds: (none)\n");
});

test('bin/ci queue serve needs --config and knows no other option', () => {
  assert.match(ci('queue', 'serve').output, /queue serve requires --config/);
  assert.match(ci('queue', 'serve', '--config', CONFIG_FILE, '--target', 'x').output, /Unknown option: --target/);
  assert.match(ci('queue', 'start').output, /Unknown queue command: start/);
});
