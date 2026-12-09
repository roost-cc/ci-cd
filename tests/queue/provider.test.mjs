import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';

import { createVmPool } from '../../lib/queue/provider.mjs';
import { loadProvider } from '../../lib/queue/providers.mjs';
import { createFakeProvider } from './fake-provider.mjs';

function newPool(provider) {
  const lines = [];
  return { pool: createVmPool(provider, { log: (line) => lines.push(line) }), lines };
}

// Whether `promise` has settled after the pending work has run.
async function settled(promise) {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 10; i += 1) await tick();
  return done;
}

test('the sweep destroys every tagged VM that no job owns', async () => {
  const provider = createFakeProvider({ leaked: ['old-1', 'old-2'] });
  const { pool, lines } = newPool(provider);
  const vm = await pool.acquire('job-a', 'gate');
  await pool.sweep();
  assert.deepEqual([...provider.vms.keys()], [vm.id]);
  assert.deepEqual(lines, ['destroying VM old-1: no job owns it', 'destroying VM old-2: no job owns it']);
});

test('a sweep that cannot list the VMs logs why and ends', async () => {
  const provider = createFakeProvider();
  provider.list = async () => {
    throw new Error('provider down');
  };
  const { pool, lines } = newPool(provider);
  await pool.sweep();
  assert.deepEqual(lines, ["could not list the provider's VMs: provider down"]);
});

test('a third VM waits at maxVms 2 until a VM is destroyed', async () => {
  const provider = createFakeProvider({ maxVms: 2 });
  const { pool } = newPool(provider);
  const first = await pool.acquire('job-a', 'gate');
  await pool.acquire('job-b', 'gate');
  const third = pool.acquire('job-c', 'gate');
  assert.equal(await settled(third), false);
  assert.equal(provider.calls.filter(([name]) => name === 'create').length, 2);
  await pool.release(first);
  assert.equal(await settled(third), true);
  assert.equal(provider.vms.size, 2);
  assert.equal(provider.peak, 2);
});

test('a failed create frees its slot', async () => {
  const provider = createFakeProvider({ maxVms: 1 });
  const create = provider.create;
  provider.create = async () => {
    throw new Error('no capacity');
  };
  const { pool } = newPool(provider);
  await assert.rejects(pool.acquire('job-a', 'gate'), { message: 'no capacity' });
  provider.create = create;
  const vm = await pool.acquire('job-b', 'gate');
  assert.ok(provider.vms.has(vm.id));
});

test('a sweep waits for a create in progress, and spares its VM', async () => {
  const provider = createFakeProvider();
  const { pool } = newPool(provider);
  const release = provider.holdCreates();
  const acquiring = pool.acquire('job-a', 'gate');
  await tick();
  // The provider has made and tagged the VM, and the create has not returned.
  assert.equal(provider.vms.size, 1);
  const sweep = pool.sweep();
  assert.equal(await settled(sweep), false);
  release();
  const vm = await acquiring;
  await sweep;
  assert.deepEqual([...provider.vms.keys()], [vm.id]);
});

test('a create waits for a sweep in progress', async () => {
  const provider = createFakeProvider({ leaked: ['old-1'] });
  let endList;
  const list = provider.list;
  provider.list = async () => {
    await new Promise((resolve) => {
      endList = resolve;
    });
    return list();
  };
  const { pool } = newPool(provider);
  const sweep = pool.sweep();
  const acquiring = pool.acquire('job-a', 'gate');
  assert.equal(await settled(acquiring), false);
  assert.equal(provider.calls.filter(([name]) => name === 'create').length, 0);
  endList();
  await sweep;
  const vm = await acquiring;
  assert.deepEqual([...provider.vms.keys()], [vm.id]);
});

test('the stop destroys the VMs that jobs own, and refuses later VMs', async () => {
  const provider = createFakeProvider({ maxVms: 1 });
  const { pool, lines } = newPool(provider);
  const vm = await pool.acquire('job-a', 'gate');
  const waiting = pool.acquire('job-b', 'gate');
  await pool.stop();
  assert.equal(provider.vms.size, 0);
  assert.deepEqual(lines, [`destroying VM ${vm.id} of job job-a: the queue is stopping`]);
  await assert.rejects(waiting, { message: 'the queue is stopping' });
  // The job's own release does not destroy the VM a second time.
  await pool.release(vm);
  assert.equal(provider.calls.filter(([name]) => name === 'destroy').length, 1);
});

test('a create that ends after the stop destroys its VM', async () => {
  const provider = createFakeProvider();
  const { pool } = newPool(provider);
  const release = provider.holdCreates();
  const acquiring = pool.acquire('job-a', 'gate');
  await tick();
  await pool.stop();
  release();
  await assert.rejects(acquiring, { message: 'the queue is stopping' });
  assert.equal(provider.vms.size, 0);
});

test('an unknown provider kind fails and names the known kinds', async () => {
  await assert.rejects(loadProvider({ kind: 'cloud', settings: '/nowhere.json' }), {
    message: "unknown provider.kind 'cloud'; known kinds: (none)",
  });
});
