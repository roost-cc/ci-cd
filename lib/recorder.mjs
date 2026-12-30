// The record of opened files. A recorder is a program that writes, for each
// file that a process of one user opens, the cgroup number of the process and
// the full path of the file. It writes JSON Lines in the shapes of
// `bpftrace -f json` (recorder/open-files.bt is the one that ci-cd ships):
//
//   {"type":"attached_probes",...}            it records from here on
//   {"type":"value","data":[<number>,"<path>"]} one open
//   {"type":"lost_events",...}                it lost opens
//
// This module starts a recorder, keeps the opens inside one root for each
// cgroup number, and says when the record can no longer be trusted: from the
// first lost open, odd line, end of the program or late marker on, the record
// is incomplete and stays so.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { createInterface } from 'node:readline';

import { spawnOr } from './spawn.mjs';
import { realTempDir } from './temp-dir.mjs';

// How long the recorder may take to write its attached_probes line. bpftrace
// takes about 2 s to attach.
export const READY_TIMEOUT_MS = 30000;

// How long a marker's open may take to come out of the recorder. A marker
// that has not come out by then makes the record incomplete.
export const MARKER_TIMEOUT_MS = 30000;

/**
 * @typedef {object} Recorder
 * @property {(number: string) => string[]} files The paths inside the root
 *   that the processes of the cgroup `number` (decimal text) opened, each once.
 * @property {() => Promise<string | null>} settle Waits until the record holds
 *   every open made before the call; resolves to null, or to the reason why
 *   the record is incomplete. It never rejects: a marker that cannot be made
 *   makes the record incomplete.
 * @property {() => string | null} problem Why the record is incomplete, or null.
 * @property {() => void} close Closes the recorder's pipe, which ends it, and
 *   removes the marker directory. The record is incomplete from then on, and
 *   a settle() that waits resolves to that reason. It never throws: a
 *   directory that it cannot remove stays for the next call.
 */

/**
 * Starts the recorder `command` with `uid` as one more word, with no shell
 * and no standard input. Resolves to a recorder when it writes its
 * attached_probes line, or to `{ problem }` when it cannot start, ends first,
 * or writes no such line within `timeouts.ready` ms: a caller tells the two
 * apart by whether `problem` is a string. The record keeps only the paths that
 * are `root` or inside it.
 * @param {{
 *   command: string[],
 *   uid: number,
 *   root: string,
 *   start?: typeof spawn,
 *   timeouts?: { ready?: number, marker?: number },
 * }} options
 * @returns {Promise<Recorder | { problem: string }>}
 */
export function openRecorder({ command, uid, root, start = spawn, timeouts = {} }) {
  const readyMs = timeouts.ready ?? READY_TIMEOUT_MS;
  const markerMs = timeouts.marker ?? MARKER_TIMEOUT_MS;
  const notStarted = (error) => `the recorder could not start: ${error.message}`;
  let thrown;
  const args = [...command.slice(1), String(uid)];
  const child = spawnOr((error) => (thrown = error), command[0], args, { stdio: ['ignore', 'pipe', 'pipe'] }, start);
  if (!child) return Promise.resolve({ problem: notStarted(thrown) });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const errors = createInterface({ input: child.stderr, crlfDelay: Infinity });
  // A path is inside the root when it starts with this; `root` may end in `/`.
  const inside = root.endsWith('/') ? root : `${root}/`;

  /** @type {Map<string, Set<string>>} */
  const opened = new Map();
  /** @type {string | null} */
  let problem = null;
  let ready = false;
  let closed = false;
  let lastError = '';
  /** @type {string | null} */
  let markerDir = null;
  // The markers that settle() waits for: each path, and what ends its wait.
  /** @type {Map<string, () => void>} */
  const markers = new Map();

  /** @type {Recorder} */
  const recorder = { files, settle, problem: () => problem, close };
  /** @type {(value: Recorder | { problem: string }) => void} */
  let resolveOpen = () => {};
  const opening = new Promise((resolve) => (resolveOpen = resolve));
  const readyTimer = setTimeout(
    () => fail(withError(`the recorder wrote no attached_probes line within ${seconds(readyMs)}`)),
    readyMs,
  );

  lines.on('line', (line) => {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return fail(`the recorder wrote a line that is not JSON: ${line}`);
    }
    if (entry?.type === 'attached_probes') {
      if (!ready && !problem) {
        ready = true;
        clearTimeout(readyTimer);
        resolveOpen(recorder);
      }
      return;
    }
    if (entry?.type === 'lost_events') return fail('the recorder lost opens');
    const kind = pairKind(entry);
    if (!kind) return fail(`the recorder wrote a line that is not a pair: ${line}`);
    if (kind === 'nameless') return;
    const [number, path] = entry.data;
    const arrived = markers.get(path);
    if (arrived) return arrived();
    if (path !== root && !path.startsWith(inside)) return;
    const key = String(number);
    if (!opened.has(key)) opened.set(key, new Set());
    opened.get(key)?.add(path);
  });
  errors.on('line', (line) => {
    if (line.trim()) lastError = line.trim();
  });
  // An output that cannot be read is a lost part of the record. readline
  // passes on each error of its stream.
  lines.on('error', (error) => fail(`the recorder's output could not be read: ${error.message}`));
  errors.on('error', (error) => fail(`the recorder's standard error could not be read: ${error.message}`));
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  child.on('error', (error) => fail(notStarted(error)));
  // The program's last lines may still be on their way when it exits, so the
  // end counts once both streams are read.
  const streamsEnded = Promise.all([
    new Promise((resolve) => lines.on('close', resolve)),
    new Promise((resolve) => errors.on('close', resolve)),
  ]);
  child.on('exit', (code, signal) => {
    streamsEnded.then(() => {
      const ended = ready ? 'the recorder ended' : 'the recorder ended before it was recording';
      fail(lastError ? `${ended}: ${lastError}` : `${ended} (${signal ?? `exit code ${code}`})`);
    });
  });

  /**
   * Makes the record incomplete for `reason`, unless it already is. Before
   * the attached_probes line, the start fails with it.
   * @param {string} reason
   */
  function fail(reason) {
    if (closed || problem) return;
    problem = reason;
    endWaits();
    if (!ready) {
      resolveOpen({ problem: reason });
      close();
    }
  }

  function endWaits() {
    for (const arrived of markers.values()) arrived();
  }

  /** @param {string} reason */
  function withError(reason) {
    return lastError ? `${reason}: ${lastError}` : reason;
  }

  /** @param {string} number */
  function files(number) {
    return [...(opened.get(number) ?? [])];
  }

  // Each marker is a new file that this process opens: once its pair has come
  // out of the recorder, so has every open made before it. bpftrace prints a
  // lost_events line only between two reads of its buffer, so a loss before
  // the first marker can show only after it; the second marker, made after
  // the first one arrived, waits for that line too.
  async function settle() {
    if (problem) return problem;
    try {
      // The kernel gives a path with every link resolved, so the marker's
      // path is in the real path of the directory.
      markerDir ??= realTempDir('ci-cd-recorder-');
      for (let n = 0; n < 2 && !problem; n++) await mark(join(markerDir, randomBytes(8).toString('hex')));
    } catch (error) {
      fail(`a marker could not be made: ${error.message}`);
    }
    return problem;
  }

  // Makes the marker file `path` and waits until its pair arrives, the time
  // limit passes or the record becomes incomplete. Its timer and its entry in
  // `markers` end with it, also when making the file fails.
  /** @param {string} path */
  async function mark(path) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const arrived = new Promise((resolve) => {
      markers.set(path, () => resolve(undefined));
      timer = setTimeout(() => fail(`a marker did not arrive within ${seconds(markerMs)}`), markerMs);
    });
    try {
      await (await open(path, 'wx')).close();
      await arrived;
    } finally {
      clearTimeout(timer);
      markers.delete(path);
    }
  }

  // Closing the pipe ends the recorder: its next write fails. Nothing of the
  // recorder keeps this process alive after this. The pipe closes once; the
  // marker directory goes on each call until a removal succeeds, so a later
  // close(), such as the one at the process's exit, tries again.
  function close() {
    if (!closed) {
      closed = true;
      problem ??= 'the recorder is closed';
      endWaits();
      clearTimeout(readyTimer);
      lines.close();
      errors.close();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }
    if (!markerDir) return;
    try {
      rmSync(markerDir, { recursive: true, force: true });
      markerDir = null;
    } catch {
      // A directory left in the temporary directory changes no verdict.
    }
  }

  return opening;
}

// The name that the kernel gives a file that has no path, such as a pipe, a
// socket or an event fd: `pipe:[746062241]`, `socket:[746060256]` or
// `anon_inode:[eventfd]`. A process opens one through a name such as
// /dev/stderr, /dev/fd/63 or /proc/<pid>/fd/<n>.
const NAMELESS = /^[a-z_]+:[^/\0]*$/;

/**
 * What `entry` is: `'open'`, a value whose data is a cgroup number and a path;
 * `'nameless'`, a value whose data is a cgroup number and the name of a file
 * that has no path, which is no file of any checkout; or null, any other line.
 * The number is a whole number that JSON.parse read exactly, so that its
 * decimal text is the one that the recorder wrote. The path is absolute, with
 * no NUL character and no `.`, `..` or empty part, as the kernel resolves it.
 * @param {any} entry
 * @returns {'open' | 'nameless' | null}
 */
function pairKind(entry) {
  const data = entry?.type === 'value' ? entry.data : null;
  if (!Array.isArray(data) || data.length !== 2) return null;
  const [number, path] = data;
  if (!Number.isSafeInteger(number) || number < 0 || typeof path !== 'string') return null;
  if (NAMELESS.test(path)) return 'nameless';
  return path.startsWith('/') && !path.includes('\0') && posix.normalize(path) === path ? 'open' : null;
}

/** @param {number} ms */
function seconds(ms) {
  return `${ms / 1000} s`;
}
