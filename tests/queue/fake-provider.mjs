// A provider for the queue's tests: it makes no VM, and records every call.
// Each fake VM has a disk in memory: `cat > <path>` with stdin writes a file,
// and a job's `docker run … ci gate --mode full` writes a canned gate.json
// under its CI_ARTIFACTS_DIR, which collect() copies off the VM.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { GATE_RESULT, artifactsReportsDir } from '../../lib/stages.mjs';

// fixtures/record.json, the example record of README "The record" with values
// for its placeholders, holds a passing gate.json.
const PASSING_GATE = JSON.parse(await readFile(new URL('./fixtures/record.json', import.meta.url), 'utf8')).repos[0]
  .gate;

const GATE_RUN = /^docker run .* -w \/work\/(\S+) -e CI_ARTIFACTS_DIR=(\S+) \S+ ci gate --mode full$/;

/**
 * What the gate of a repo does on the fake VM: write a gate.json that passes
 * or fails, write none, write one that fails the gate schema, or never end.
 * @typedef {'pass' | 'fail' | 'missing' | 'invalid' | 'hang'} FakeGate
 */

/**
 * @param {{ maxVms?: number, leaked?: string[], gates?: Record<string, FakeGate>, onGate?: (repo: string) => void }} [options]
 *   `leaked`: the ids of tagged VMs that exist before the queue starts.
 *   `gates`: what each repo's gate does, by repo name; `pass` for a repo it does not name.
 *   `onGate`: called with the repo's name each time its gate runs, for example to move a remote's main.
 */
export function createFakeProvider({ maxVms = 2, leaked = [], gates = {}, onGate = () => {} } = {}) {
  /** @type {Map<string, { id: string }>} The VMs that exist now. */
  const vms = new Map(leaked.map((id) => [id, { id }]));
  /** @type {Map<string, Map<string, Buffer>>} Each VM's files, by VM id; kept after the VM is destroyed. */
  const disks = new Map();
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
    disks,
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
      disks.set(vm.id, new Map());
      peak = Math.max(peak, vms.size);
      if (held) await held;
      return vm;
    },
    async run(vm, command, { stdin, onOutput } = {}) {
      calls.push(['run', vm.id, command]);
      const disk = disks.get(vm.id);
      if (stdin) {
        const chunks = [];
        for await (const chunk of stdin) chunks.push(chunk);
        const target = /^cat > (\S+)$/.exec(command)?.[1];
        if (target) disk.set(target, Buffer.concat(chunks));
      }
      const gateRun = GATE_RUN.exec(command);
      if (!gateRun) return 0;
      const [, repo, artifactsDir] = gateRun;
      onGate(repo);
      const gate = gates[repo] ?? 'pass';
      if (gate === 'hang') return new Promise(() => {});
      onOutput?.(Buffer.from(`ci-cd: gate of ${repo}: ${gate}\n`));
      const resultPath = join(artifactsReportsDir(artifactsDir), GATE_RESULT);
      if (gate === 'pass' || gate === 'fail')
        disk.set(resultPath, Buffer.from(JSON.stringify({ ...PASSING_GATE, verdict: gate })));
      if (gate === 'invalid') disk.set(resultPath, Buffer.from(JSON.stringify({ schema: 'ci-cd-gate/v1' })));
      return gate === 'pass' ? 0 : 1;
    },
    async collect(vm, remotePath, localDir) {
      calls.push(['collect', vm.id, remotePath, localDir]);
      for (const [path, data] of disks.get(vm.id) ?? []) {
        if (!path.startsWith(`${remotePath}/`)) continue;
        const local = join(localDir, path.slice(remotePath.length + 1));
        await mkdir(dirname(local), { recursive: true });
        await writeFile(local, data);
      }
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
