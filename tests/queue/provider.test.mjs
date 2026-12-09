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

test('an acquire whose signal aborts while it waits for a slot makes no VM, and frees the slot', async () => {
  const provider = createFakeProvider({ maxVms: 1 });
  const { pool } = newPool(provider);
  const first = await pool.acquire('job-a', 'gate');
  const limit = new AbortController();
  const waiting = pool.acquire('job-b', 'gate', limit.signal);
  limit.abort(new Error('time limit'));
  await pool.release(first);
  await assert.rejects(waiting, { message: 'time limit' });
  assert.equal(provider.calls.filter(([name]) => name === 'create').length, 1);
  const vm = await pool.acquire('job-c', 'gate');
  assert.deepEqual([...provider.vms.keys()], [vm.id]);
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

// Makes the provider's destroy fail for each VM id in the returned set.
function failDestroys(provider) {
  const failing = new Set();
  const destroy = provider.destroy;
  provider.destroy = async (vm) => {
    if (failing.has(vm.id)) throw new Error('destroy failed');
    return destroy(vm);
  };
  return failing;
}

// Each way a cleanup can fail and leave a VM that no job owns. `leak` returns its id.
const FAILED_CLEANUPS = [
  {
    name: 'a release whose destroy fails',
    leaked: [],
    async leak(pool, failing) {
      const vm = await pool.acquire('job-a', 'gate');
      failing.add(vm.id);
      await assert.rejects(pool.release(vm), { message: 'destroy failed' });
      return vm.id;
    },
  },
  {
    name: 'a sweep that cannot destroy a leaked VM',
    leaked: ['old-1'],
    async leak(pool, failing) {
      failing.add('old-1');
      await pool.sweep();
      return 'old-1';
    },
  },
];

for (const cleanup of FAILED_CLEANUPS) {
  for (const removal of ['a later sweep destroys it', 'the provider no longer lists it']) {
    test(`after ${cleanup.name}, the VM keeps its slot until ${removal}`, async () => {
      const provider = createFakeProvider({ maxVms: 1, leaked: cleanup.leaked });
      const failing = failDestroys(provider);
      const { pool } = newPool(provider);
      const id = await cleanup.leak(pool, failing);
      const next = pool.acquire('job-b', 'gate');
      assert.equal(await settled(next), false);
      // A second sweep that fails again keeps the one slot.
      await pool.sweep();
      assert.equal(await settled(next), false);
      assert.deepEqual([...provider.vms.keys()], [id]);
      if (removal === 'the provider no longer lists it') provider.vms.delete(id);
      else failing.delete(id);
      await pool.sweep();
      const vm = await next;
      assert.deepEqual([...provider.vms.keys()], [vm.id]);
      assert.equal(provider.peak, 1);
    });
  }
}

test('a stop whose destroy fails, and a create that ends after the stop, leave the VM to a later sweep', async () => {
  const provider = createFakeProvider({ maxVms: 2 });
  const failing = failDestroys(provider);
  const { pool, lines } = newPool(provider);
  const vm = await pool.acquire('job-a', 'gate');
  failing.add(vm.id);
  const release = provider.holdCreates();
  const acquiring = pool.acquire('job-b', 'gate');
  await tick();
  failing.add('vm-2');
  await pool.stop();
  release();
  await assert.rejects(acquiring, { message: 'the queue is stopping' });
  assert.deepEqual([...provider.vms.keys()], [vm.id, 'vm-2']);
  assert.ok(lines.includes(`could not destroy VM ${vm.id}: destroy failed`));
  assert.ok(lines.includes('could not destroy VM vm-2: destroy failed'));
  failing.clear();
  await pool.sweep();
  assert.equal(provider.vms.size, 0);
});

test("a create that never ends does not hold a sweep or later acquires forever: its job's limit ends the wait", async () => {
  const provider = createFakeProvider({ maxVms: 2 });
  // The first create makes and tags vm-1, and never ends; later creates end.
  const create = provider.create;
  provider.create = (size) => {
    provider.create = create;
    create(size);
    return new Promise(() => {});
  };
  const { pool } = newPool(provider);
  const limit = new AbortController();
  pool.acquire('job-a', 'gate', limit.signal);
  await tick();
  const sweep = pool.sweep();
  const next = pool.acquire('job-b', 'gate');
  assert.equal(await settled(sweep), false);
  limit.abort(new Error('time limit'));
  await sweep;
  const vm = await next;
  // No job owns vm-1, so the sweep destroyed it.
  assert.deepEqual([...provider.vms.keys()], [vm.id]);
});

// Each way a job can wait in acquire() while a sweep finds a leaked VM. `before`
// runs before the sweep; `during` runs while the sweep destroys the leaked VM,
// and resolves to `{ waiting }`, the waiting acquire. `creates`: the creates
// before the leak goes.
const ACQUIRES_DURING_A_LEAK = [
  {
    name: 'an acquire that starts while the sweep runs',
    creates: 0,
    async before() {},
    during: async (pool) => ({ waiting: pool.acquire('job-b', 'gate') }),
  },
  {
    name: 'an acquire that gets its slot from a release while the sweep runs',
    creates: 1,
    async before(pool) {
      const vm = await pool.acquire('job-a', 'gate');
      return { vm, waiting: pool.acquire('job-b', 'gate') };
    },
    async during(pool, { vm, waiting }) {
      await pool.release(vm);
      return { waiting };
    },
  },
];

for (const wait of ACQUIRES_DURING_A_LEAK) {
  test(`${wait.name} waits for a slot again when the sweep leaks a VM`, async () => {
    const provider = createFakeProvider({ maxVms: 1, leaked: ['old'] });
    const failing = failDestroys(provider);
    failing.add('old');
    // The sweep's destroy of old waits until endDestroy() is called, and then fails.
    let endDestroy;
    const destroyEnds = new Promise((resolve) => {
      endDestroy = resolve;
    });
    let destroyingOld = false;
    const destroy = provider.destroy;
    provider.destroy = async (vm) => {
      if (vm.id === 'old') {
        destroyingOld = true;
        await destroyEnds;
      }
      return destroy(vm);
    };
    const { pool } = newPool(provider);
    const state = await wait.before(pool);
    const sweep = pool.sweep();
    const { waiting } = await wait.during(pool, state);
    await until(() => destroyingOld);
    endDestroy();
    await sweep;
    assert.equal(await settled(waiting), false);
    assert.equal(provider.calls.filter(([name]) => name === 'create').length, wait.creates);
    // The leaked VM goes; the next sweep frees its slot for the job.
    failing.delete('old');
    await pool.sweep();
    const vm = await waiting;
    assert.deepEqual([...provider.vms.keys()], [vm.id]);
  });
}

// Makes each destroy wait until `end()` is called, and then fail for a VM that
// is already gone, as a real provider's destroy does. `attempts` lists the VM
// id of each destroy.
function holdDestroys(provider) {
  const attempts = [];
  let end;
  const ended = new Promise((resolve) => {
    end = resolve;
  });
  const destroy = provider.destroy;
  provider.destroy = async (vm) => {
    attempts.push(vm.id);
    await ended;
    if (!provider.vms.has(vm.id)) throw new Error(`no VM ${vm.id}`);
    return destroy(vm);
  };
  return { attempts, end };
}

// Waits until `check()` holds.
async function until(check) {
  for (let i = 0; i < 50 && !check(); i += 1) await tick();
  assert.ok(check());
}

// Each way the pool destroys a VM that it holds. `begin` makes the VM and
// returns a function that starts its destroy and resolves when the destroy ends.
const POOL_DESTROYS = [
  {
    name: 'a release',
    async begin(pool) {
      const vm = await pool.acquire('job-a', 'gate');
      return () => pool.release(vm);
    },
  },
  {
    name: 'a stop',
    async begin(pool) {
      await pool.acquire('job-a', 'gate');
      return () => pool.stop();
    },
  },
  {
    name: 'a create that ends after a stop',
    // The sweep waits for the create, so its destroy cannot start during the list.
    beforeListOnly: true,
    async begin(pool, provider) {
      const endCreate = provider.holdCreates();
      const acquiring = pool.acquire('job-a', 'gate');
      await tick();
      await pool.stop();
      return () => {
        endCreate();
        return acquiring.catch(() => {});
      };
    },
  },
];

for (const destroy of POOL_DESTROYS) {
  for (const when of ['before the sweep lists the VMs', 'during the list']) {
    if (destroy.beforeListOnly && when === 'during the list') continue;
    test(`a sweep that runs while ${destroy.name} destroys its VM (${when}) does not destroy it again, and the slot is free when the destroy ends`, async () => {
      const provider = createFakeProvider({ maxVms: 1 });
      const { attempts, end } = holdDestroys(provider);
      const { pool, lines } = newPool(provider);
      const start = await destroy.begin(pool, provider);
      if (when === 'during the list') {
        // The destroy starts and ends while list() runs, and list() still names the VM.
        const list = provider.list;
        provider.list = async () => {
          const vms = await list();
          const destroyed = start();
          end();
          await destroyed;
          return vms;
        };
        await pool.sweep();
      } else {
        const destroyed = start();
        await until(() => attempts.length === 1);
        // The sweep spares the VM, so it does not wait for its destroy.
        assert.equal(await settled(pool.sweep()), true);
        end();
        await destroyed;
      }
      assert.deepEqual(attempts, ['vm-1']);
      assert.equal(provider.vms.size, 0);
      assert.deepEqual(
        lines.filter((line) => line.startsWith('could not destroy')),
        [],
      );
      if (destroy.name === 'a release') {
        const vm = await pool.acquire('job-b', 'gate');
        assert.deepEqual([...provider.vms.keys()], [vm.id]);
        assert.equal(provider.peak, 1);
      }
    });
  }
}

test('an unknown provider kind fails and names the known kinds', async () => {
  await assert.rejects(loadProvider({ kind: 'cloud', settings: '/nowhere.json' }), {
    message: "unknown provider.kind 'cloud'; known kinds: (none)",
  });
});
