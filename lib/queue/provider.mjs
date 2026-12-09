// The provider seam: the operations a VM provider gives the queue, and the VM
// pool, which keeps the queue at or under the provider's limit on concurrent
// VMs, records which job owns each VM, and destroys the VMs that no job owns.

/**
 * A VM that a provider made. `id` names it; the rest is the provider's own.
 * @typedef {{ id: string }} Vm
 */

/**
 * A VM provider. The provider tags every VM it makes, so `list()` finds the VMs
 * that a stopped queue left behind.
 * @typedef {object} Provider
 * @property {number} maxVms The limit on concurrent VMs, from the provider's settings.
 * @property {(size: string) => Promise<Vm>} create
 *   Makes a VM of `size` (a size the provider's settings define) from the
 *   provider's machine image. Resolves once SSH answers.
 * @property {(vm: Vm, command: string, options?: { stdin?: import('node:stream').Readable, onOutput?: (chunk: Buffer) => void }) => Promise<number>} run
 *   Runs a shell command on the VM. Streams its output to `onOutput`, feeds it
 *   `stdin`, and resolves to its exit code.
 * @property {(vm: Vm, remotePath: string, localDir: string) => Promise<void>} collect
 *   Copies a directory off the VM: each file under `remotePath` lands under
 *   `localDir` at the same relative path.
 * @property {(vm: Vm) => Promise<void>} destroy Deletes the VM.
 * @property {() => Promise<Vm[]>} list Every VM that the provider tagged.
 */

/**
 * The pool of the queue's VMs.
 * @param {Provider} provider
 * @param {{ log: (line: string) => void }} io
 */
export function createVmPool(provider, { log }) {
  /** @type {Map<string, { vm: Vm, owner: string }>} The VMs that jobs own, by VM id. */
  const owned = new Map();
  /** @type {Map<string, Vm>} The VMs that no job owns and that a destroy could not remove, by VM id. */
  const leaked = new Map();
  // A slot is a VM that the pool holds, is making, or knows to be leaked. A
  // leaked VM keeps its slot until a sweep destroys it or the provider no
  // longer lists it. Free slots go to the waiters in the order they asked.
  let slots = 0;
  /** @type {(() => void)[]} */
  const waiters = [];
  /** @type {Set<Promise<unknown>>} The creates in progress: their VMs have no owner yet. Each settles when its create ends or its job's signal aborts. */
  const creating = new Set();
  /** @type {Set<string>} The ids of the VMs whose destroy runs now: they have no owner, and a sweep spares them. */
  const destroying = new Set();
  /** @type {Promise<void> | null} */
  let sweeping = null;
  let stopped = false;

  function takeSlot() {
    if (slots < provider.maxVms) {
      slots += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiters.push(resolve));
  }

  function freeSlot() {
    slots -= 1;
    while (slots < provider.maxVms && waiters.length > 0) {
      slots += 1;
      waiters.shift()();
    }
  }

  /**
   * Destroys a VM that holds a slot, and frees the slot. If the destroy fails,
   * the VM is leaked: it keeps its slot, and the next sweep destroys it.
   * @param {Vm} vm
   */
  async function destroyHeld(vm) {
    destroying.add(vm.id);
    try {
      await provider.destroy(vm);
    } catch (error) {
      leaked.set(vm.id, vm);
      throw error;
    } finally {
      destroying.delete(vm.id);
    }
    freeSlot();
  }

  /**
   * A VM for the job `owner`. Waits while the pool holds `maxVms` VMs, and
   * while a sweep runs. If `signal` aborts during the wait, makes no VM. If it
   * aborts during the create, sweeps stop waiting for the create.
   * @param {string} owner
   * @param {string} size
   * @param {AbortSignal} [signal]
   * @returns {Promise<Vm>}
   */
  async function acquire(owner, size, signal) {
    // The slot is taken when no sweep runs, and checked again after the wait
    // for it: meanwhile a sweep may have started, or found a leaked VM, which
    // takes a slot of its own and can put `slots` over `maxVms`.
    for (;;) {
      while (sweeping) await sweeping;
      if (stopped) throw new Error('the queue is stopping');
      await takeSlot();
      if (stopped || (!sweeping && slots <= provider.maxVms)) break;
      freeSlot();
    }
    let vm;
    try {
      // From here to `creating.add` nothing waits, so a sweep sees this create.
      if (stopped) throw new Error('the queue is stopping');
      signal?.throwIfAborted();
      const create = provider.create(size);
      // A sweep waits for this create until it ends, or until `signal` cuts
      // the job off from it: a create that never ends then holds no sweep, and
      // the sweep may destroy its VM.
      const waited = new Promise((resolve) => {
        create.then(resolve, resolve);
        signal?.addEventListener('abort', resolve, { once: true });
      });
      creating.add(waited);
      try {
        vm = await create;
      } finally {
        creating.delete(waited);
      }
    } catch (error) {
      freeSlot();
      throw error;
    }
    if (stopped) {
      await destroyHeld(vm).catch((error) => log(`could not destroy VM ${vm.id}: ${error.message}`));
      throw new Error('the queue is stopping');
    }
    owned.set(vm.id, { vm, owner });
    return vm;
  }

  /**
   * Destroys the job's VM and frees its slot. A VM that the stop already
   * destroyed is not destroyed again. If the destroy fails, the VM keeps its
   * slot and no owner, so the next sweep destroys it.
   * @param {Vm} vm
   */
  async function release(vm) {
    if (!owned.has(vm.id)) return;
    owned.delete(vm.id);
    await destroyHeld(vm);
  }

  /**
   * Destroys every VM from the provider's list() that no job owns. A VM that a
   * create in progress makes has no owner yet, so the sweep waits for each
   * create in progress until it ends or its job's signal aborts, and no new
   * create starts until the sweep ends. A VM
   * that a job owns or that the pool destroys, at the start or the end of the
   * list(), is the pool's: its release or its destroy removes it, not the
   * sweep. A sweep that cannot list the VMs logs why; the next sweep tries
   * again. A VM that the sweep cannot destroy is leaked, and keeps a slot.
   */
  function sweep() {
    sweeping ??= (async () => {
      try {
        await Promise.allSettled([...creating]);
        const spared = new Set([...owned.keys(), ...destroying]);
        let vms;
        try {
          vms = await provider.list();
        } catch (error) {
          log(`could not list the provider's VMs: ${error.message}`);
          return;
        }
        for (const id of [...owned.keys(), ...destroying]) spared.add(id);
        for (const vm of vms) {
          if (spared.has(vm.id)) continue;
          log(`destroying VM ${vm.id}: no job owns it`);
          try {
            await provider.destroy(vm);
          } catch (error) {
            log(`could not destroy VM ${vm.id}: ${error.message}`);
            if (!leaked.has(vm.id)) {
              leaked.set(vm.id, vm);
              slots += 1;
            }
            continue;
          }
          if (leaked.delete(vm.id)) freeSlot();
        }
        // A leaked VM that the provider no longer lists is gone.
        const listed = new Set(vms.map(({ id }) => id));
        for (const id of [...leaked.keys()]) {
          if (listed.has(id)) continue;
          leaked.delete(id);
          freeSlot();
        }
      } finally {
        sweeping = null;
      }
    })();
    return sweeping;
  }

  /**
   * Stops the pool: destroys every VM that a job owns, and refuses every later
   * acquire. A create in progress destroys its VM when it ends.
   */
  async function stop() {
    stopped = true;
    // Each waiter takes a slot, sees the stop, and frees the slot.
    for (const waiter of waiters.splice(0)) {
      slots += 1;
      waiter();
    }
    const vms = [...owned.values()];
    owned.clear();
    await Promise.allSettled(
      vms.map(async ({ vm, owner }) => {
        log(`destroying VM ${vm.id} of job ${owner}: the queue is stopping`);
        await destroyHeld(vm).catch((error) => log(`could not destroy VM ${vm.id}: ${error.message}`));
      }),
    );
  }

  return { acquire, release, sweep, stop };
}
