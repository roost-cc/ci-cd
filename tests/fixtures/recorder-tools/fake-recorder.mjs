// A recorder of opened files for the tests, with no root and no bpftrace. It
// writes the lines of a recorder (README "The recorder") on standard output:
//
// 1. the attached_probes line, at its start;
// 2. each line that a unit appends to the events file (its first argument)
//    after the fake started,
//    as the unit wrote it: tests/fixtures/gate-v2-units-recorder/units/unit.sh
//    appends a pair for each file that it reads, with its own cgroup number;
// 3. a pair for each new file below TMPDIR, with the number 0: the gate makes
//    its markers there.
//
// Each line of the events file comes out before the pair of a file that was
// made after the line was written. With --lose-after-first it writes a
// lost_events line after the first line of the events file. It appends
// `start` to <events file>.log when it starts, and `marker <path>` for each
// pair of a file below TMPDIR. Its last argument is the user id, which it
// does not read. It ends when its standard output closes or its parent ends.
import { appendFileSync, closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [events, ...flags] = process.argv.slice(2);
const loseAfterFirst = flags.includes('--lose-after-first');
const log = `${events}.log`;
const top = realpathSync(tmpdir());
const parent = process.ppid;
const POLL_MS = 20;

process.stdout.on('error', () => process.exit(0));
const write = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

// The files below `dir`, each once, by their real path.
function filesBelow(dir, into = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return into;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) filesBelow(path, into);
    else into.push(path);
  }
  return into;
}

const seen = new Set(filesBelow(top));
// The lines that an earlier run appended are not this run's opens.
let offset = (() => {
  try {
    return statSync(events).size;
  } catch {
    return 0;
  }
})();
let partial = '';
let copied = 0;

// The lines that were appended to the events file since the last read.
function newEvents() {
  let size;
  try {
    size = statSync(events).size;
  } catch {
    return [];
  }
  if (size <= offset) return [];
  const buffer = Buffer.alloc(size - offset);
  const fd = openSync(events, 'r');
  try {
    readSync(fd, buffer, 0, buffer.length, offset);
  } finally {
    closeSync(fd);
  }
  offset = size;
  const lines = (partial + buffer.toString()).split('\n');
  partial = lines.pop();
  return lines.filter((line) => line !== '');
}

function poll() {
  if (process.ppid !== parent) process.exit(0);
  // The files first: a marker that this scan finds was made after each line
  // that the read below finds.
  const made = filesBelow(top).filter((path) => !seen.has(path));
  for (const line of newEvents()) {
    process.stdout.write(`${line}\n`);
    copied += 1;
    if (loseAfterFirst && copied === 1) write({ type: 'lost_events', count: 1, data: { events: 1 } });
  }
  for (const path of made) {
    seen.add(path);
    appendFileSync(log, `marker ${path}\n`);
    write({ type: 'value', data: [0, path] });
  }
}

appendFileSync(log, 'start\n');
write({ type: 'attached_probes', count: 1, data: { probes: 1 } });
setInterval(poll, POLL_MS);
