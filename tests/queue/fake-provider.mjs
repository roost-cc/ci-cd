// A provider for the queue's tests: it makes no VM, and records every call.

/**
 * @param {{ maxVms?: number, leaked?: string[] }} [options]
 *   `leaked`: the ids of tagged VMs that exist before the queue starts.
 */
export function createFakeProvider({ maxVms = 2, leaked = [] } = {}) {
  /** @type {Map<string, { id: string }>} The VMs that exist now. */
  const vms = new Map(leaked.map((id) => [id, { id }]));
  /** @type {unknown[][]} */
  const calls = [];
  let made = 0;
  let peak = 0;
  // Set by holdCreates(): a create makes and tags its VM, then waits here,
  // as a real create waits for SSH.
  let held = null;

  return {
    maxVms,
    calls,
    vms,
    /** The most VMs that existed at one time, leaked VMs included. */
    get peak() {
      return peak;
    },
    /** Holds every later create until the returned function is called. */
    holdCreates() {
      let release;
      held = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        held = null;
        release();
      };
    },
    async create(size) {
      calls.push(['create', size]);
      made += 1;
      const vm = { id: `vm-${made}` };
      vms.set(vm.id, vm);
      peak = Math.max(peak, vms.size);
      if (held) await held;
      return vm;
    },
    async run(vm, command) {
      calls.push(['run', vm.id, command]);
      return 0;
    },
    async collect(vm, remotePath, localDir) {
      calls.push(['collect', vm.id, remotePath, localDir]);
    },
    async destroy(vm) {
      calls.push(['destroy', vm.id]);
      vms.delete(vm.id);
    },
    async list() {
      calls.push(['list']);
      return [...vms.values()];
    },
  };
}
