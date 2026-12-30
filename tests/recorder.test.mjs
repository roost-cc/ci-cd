// lib/recorder.mjs: start a recorder, keep the opens inside a root for each
// cgroup number, make the two markers, and tell when the record is
// incomplete. A fake program stands in for the recorder: the test writes its
// output lines and makes it end. No case needs root or bpftrace.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, watch } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';

import { MARKER_TIMEOUT_MS, openRecorder, READY_TIMEOUT_MS } from '../lib/recorder.mjs';
import { alive } from './alive.mjs';
import { tempDir } from './temp-dir.mjs';

const ROOT = '/work/repo';
const ATTACHED = JSON.stringify({ type: 'attached_probes', count: 1, data: { probes: 1 } });

// A fake recorder program: standard output and error that the test writes to,
// and `exit` and `error` events that the test emits. `started` holds the
// arguments of the start.
function fakeProgram() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unrefs: 0,
    unref() {
      child.unrefs += 1;
    },
  });
  const started = [];
  const start = (file, args, options) => {
    started.push({ file, args, options });
    return child;
  };
  return { child, start, started };
}

// The line of an open of `path` by the cgroup `number`.
function pair(number, path) {
  return JSON.stringify({ type: 'value', data: [number, path] });
}

// Writes `lines` to the fake's standard output, one line each.
function write(child, ...lines) {
  for (const line of lines) child.stdout.write(`${line}\n`);
}

// Ends the fake: both streams end, then it exits with `code`.
function end(child, code) {
  child.stdout.end();
  child.stderr.end();
  child.emit('exit', code, null);
}

// Starts a recorder on a fake and makes it ready.
async function readyRecorder(options = {}) {
  const fake = fakeProgram();
  const opening = openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start: fake.start, ...options });
  write(fake.child, ATTACHED);
  const recorder = await opening;
  return { ...fake, recorder };
}

// Resolves when the record has a problem: polls problem() once each turn of
// the event loop, so it waits on the line that the test wrote, not for a time.
async function problemOf(recorder) {
  while (recorder.problem() === null) await new Promise((resolve) => setImmediate(resolve));
  return recorder.problem();
}

// Points os.tmpdir() at a directory of the test for the test's time, and
// calls `onMarker(path)` with the real path of each file that appears in a
// directory below it. Each new directory is watched, then read, so no file
// made right after its directory is missed. A directory that the recorder
// already removed is not read.
function watchMarkers(t, onMarker) {
  const dir = realpathSync(tempDir(t, 'ci-cd-recorder-test-'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  const watchers = [];
  const seen = new Set();
  const scan = (sub) => {
    if (!existsSync(sub)) return;
    for (const name of readdirSync(sub)) {
      const path = join(sub, name);
      if (seen.has(path)) continue;
      seen.add(path);
      onMarker(path);
    }
  };
  const scanTop = () => {
    for (const name of readdirSync(dir)) {
      const sub = join(dir, name);
      if (seen.has(sub)) continue;
      seen.add(sub);
      watchers.push(watch(sub, () => scan(sub)));
      scan(sub);
    }
  };
  watchers.push(watch(dir, scanTop));
  t.after(() => {
    for (const watcher of watchers) watcher.close();
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });
  return dir;
}

describe('openRecorder', () => {
  test('starts the command with the user id as one more word, with no shell and no standard input', async () => {
    const fake = fakeProgram();
    const opening = openRecorder({
      command: ['sudo', '-n', '/usr/bin/bpftrace', '-f', 'json', '/x/open-files.bt'],
      uid: 1000,
      root: ROOT,
      start: fake.start,
    });
    write(fake.child, ATTACHED);
    const recorder = await opening;
    recorder.close();
    assert.equal(fake.started.length, 1);
    const [{ file, args, options }] = fake.started;
    assert.equal(file, 'sudo');
    assert.deepEqual(args, ['-n', '/usr/bin/bpftrace', '-f', 'json', '/x/open-files.bt', '1000']);
    assert.ok(!options.shell);
    assert.equal(options.stdio[0], 'ignore');
  });

  test('resolves to a recorder at the attached_probes line', async () => {
    const { recorder } = await readyRecorder();
    assert.equal(typeof recorder.files, 'function');
    assert.equal(recorder.problem(), null);
    recorder.close();
  });

  test('resolves to a problem when the program cannot start', async () => {
    const fake = fakeProgram();
    const opening = openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start: fake.start });
    fake.child.emit('error', Object.assign(new Error('spawn rec ENOENT'), { code: 'ENOENT' }));
    const { problem } = await opening;
    assert.match(problem, /could not start/);
    assert.match(problem, /ENOENT/);
  });

  test('resolves to a problem when starting the program throws', async () => {
    const start = () => {
      throw new Error('spawn ENOTDIR');
    };
    const { problem } = await openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start });
    assert.equal(problem, 'the recorder could not start: spawn ENOTDIR');
  });

  test('resolves to a problem for each command that spawn refuses at once or later', async () => {
    for (const command of [['/nonexistent/bpftrace'], ['/etc/passwd/bpftrace'], ['bpf\u0000trace']]) {
      const { problem } = await openRecorder({ command, uid: 1000, root: ROOT });
      assert.match(problem, /^the recorder could not start: /, JSON.stringify(command));
    }
  });

  test('resolves to a problem with the last line of standard error when the program ends first', async () => {
    const fake = fakeProgram();
    const opening = openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start: fake.start });
    fake.child.stderr.write('sudo: a terminal is required\nsudo: a password is required\n');
    end(fake.child, 1);
    const { problem } = await opening;
    assert.equal(problem, 'the recorder ended before it was recording: sudo: a password is required');
  });

  test('resolves to a problem when the program writes no attached_probes line in time', async () => {
    const fake = fakeProgram();
    const opening = openRecorder({
      command: ['rec'],
      uid: 1000,
      root: ROOT,
      start: fake.start,
      timeouts: { ready: 5 },
    });
    fake.child.stderr.write('WARNING: slow start\n');
    const { problem } = await opening;
    assert.match(problem, /no attached_probes line within 0\.005 s/);
    assert.match(problem, /WARNING: slow start$/);
    assert.ok(fake.child.unrefs > 0, 'the failed recorder lets the process end');
  });

  test('a problem before the attached_probes line resolves to it', async () => {
    const fake = fakeProgram();
    const opening = openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start: fake.start });
    write(fake.child, JSON.stringify({ type: 'lost_events', count: 3, data: { events: 3 } }));
    const { problem } = await opening;
    assert.match(problem, /lost/);
  });

  test('the time limits are 30 s each when the caller gives none', async (t) => {
    assert.equal(READY_TIMEOUT_MS, 30000);
    assert.equal(MARKER_TIMEOUT_MS, 30000);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fake = fakeProgram();
    const opening = openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start: fake.start });
    let result;
    opening.then((value) => (result = value));
    t.mock.timers.tick(READY_TIMEOUT_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result, undefined);
    t.mock.timers.tick(1);
    assert.match((await opening).problem, /within 30 s/);
  });

  test('settle() waits 30 s for a marker when the caller gives no limit', async (t) => {
    watchMarkers(t, () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { recorder } = await readyRecorder();
    let result;
    const settling = recorder.settle().then((value) => (result = value));
    t.mock.timers.tick(MARKER_TIMEOUT_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result, undefined);
    t.mock.timers.tick(1);
    await settling;
    assert.match(result, /marker did not arrive within 30 s/);
    recorder.close();
  });
});

describe('recorder.files', () => {
  test('gives the paths inside the root of one number, each once', async () => {
    const { child, recorder } = await readyRecorder();
    const odd = `${ROOT}/a dir/it's "x"\\y\nz.txt`;
    write(
      child,
      pair(17, `${ROOT}/a.js`),
      pair(17, `${ROOT}/a.js`),
      pair(17, ROOT),
      pair(17, odd),
      pair(17, '/work/repo-other/b.js'),
      pair(17, '/etc/passwd'),
      pair(18, `${ROOT}/c.js`),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(recorder.files('17').toSorted(), [ROOT, odd, `${ROOT}/a.js`].toSorted());
    assert.deepEqual(recorder.files('18'), [`${ROOT}/c.js`]);
    assert.deepEqual(recorder.files('19'), []);
    assert.equal(recorder.problem(), null);
    recorder.close();
  });

  // A file that has no path, such as a pipe or a socket, is no file of the
  // checkout: the kernel names it as readlink shows it here, and an open of
  // /dev/stderr or /dev/fd/63 writes that name.
  test('skips the opens of a file that has no path, and the record stays complete', async () => {
    const pipe = execFileSync('sh', ['-c', 'echo | readlink /proc/self/fd/0'], { encoding: 'utf8' }).trim();
    const socket = execFileSync('sh', ['-c', 'readlink /proc/self/fd/1'], { encoding: 'utf8' }).trim();
    assert.match(pipe, /^pipe:\[\d+\]$/);
    assert.match(socket, /^socket:\[\d+\]$/);
    const { child, recorder } = await readyRecorder();
    write(
      child,
      pair(17, pipe),
      pair(999, socket),
      pair(17, 'anon_inode:[eventfd]'),
      pair(17, 'anon_inode:inotify'),
      pair(17, `${ROOT}/a.js`),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(recorder.files('17'), [`${ROOT}/a.js`]);
    assert.deepEqual(recorder.files('999'), []);
    assert.equal(recorder.problem(), null);
    recorder.close();
  });

  // The root as git or the caller may name it: `/`, with a `/` at its end, or
  // with a space at its end, which is part of the directory's name.
  for (const [root, inside, outside] of [
    ['/', '/repo/x', null],
    ['/work/repo/', '/work/repo/x', '/work/repo-other/x'],
    ['/work/repo ', '/work/repo /x', '/work/repo/x'],
  ]) {
    test(`keeps the opens inside the root ${JSON.stringify(root)}`, async () => {
      const { child, recorder } = await readyRecorder({ root });
      write(child, pair(17, inside), ...(outside ? [pair(17, outside)] : []));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(recorder.files('17'), [inside]);
      recorder.close();
    });
  }
});

describe('recorder.settle', () => {
  test('makes two markers, the second after the first pair arrived, and resolves to null', async (t) => {
    let child;
    const markers = [];
    let firstAnswered = false;
    watchMarkers(t, (path) => {
      markers.push(path);
      if (markers.length === 1) {
        // The first marker is answered on the next turn, so a second file
        // made before the answer would show here.
        setImmediate(() => {
          assert.equal(markers.length, 1, 'no second marker before the first pair');
          firstAnswered = true;
          write(child, pair(5, path));
        });
      } else {
        assert.ok(firstAnswered, 'the second marker comes after the first pair');
        write(child, pair(5, path));
      }
    });
    const ready = await readyRecorder();
    child = ready.child;
    assert.equal(await ready.recorder.settle(), null);
    assert.equal(markers.length, 2);
    assert.notEqual(markers[0], markers[1]);
    for (const marker of markers) assert.ok(existsSync(marker));
    ready.recorder.close();
  });

  test('keeps no marker in a set, also when the root holds the markers', async (t) => {
    let child;
    const dir = watchMarkers(t, (path) => write(child, pair(5, path)));
    const ready = await readyRecorder({ root: dir });
    child = ready.child;
    assert.equal(await ready.recorder.settle(), null);
    assert.deepEqual(ready.recorder.files('5'), []);
    ready.recorder.close();
  });

  test('a marker that does not arrive in time makes the record incomplete', async (t) => {
    watchMarkers(t, () => {});
    const { recorder } = await readyRecorder({ timeouts: { marker: 5 } });
    const problem = await recorder.settle();
    assert.match(problem, /marker did not arrive within 0\.005 s/);
    assert.equal(recorder.problem(), problem);
    recorder.close();
  });

  test("a marker's pair with a number that is not valid makes the record incomplete", async (t) => {
    let child;
    watchMarkers(t, (path) => write(child, pair(-1, path)));
    const ready = await readyRecorder();
    child = ready.child;
    assert.match(await ready.recorder.settle(), /not a pair/);
    ready.recorder.close();
  });

  for (const stream of ['stdout', 'stderr']) {
    test(`an error reading the recorder's ${stream} while a marker is awaited ends the wait with it`, async (t) => {
      let child;
      watchMarkers(t, () => child[stream].destroy(new Error('read EIO')));
      const ready = await readyRecorder();
      child = ready.child;
      assert.match(await ready.recorder.settle(), /could not be read: read EIO/);
      ready.recorder.close();
    });
  }

  test('a problem while a marker is awaited ends the wait with it', async (t) => {
    let child;
    watchMarkers(t, () => write(child, JSON.stringify({ type: 'lost_events', count: 1, data: { events: 1 } })));
    const ready = await readyRecorder();
    child = ready.child;
    assert.match(await ready.recorder.settle(), /lost/);
    ready.recorder.close();
  });

  test('a marker directory that cannot be made makes the record incomplete', async (t) => {
    const dir = watchMarkers(t, () => {});
    process.env.TMPDIR = join(dir, 'missing');
    const { recorder } = await readyRecorder({ timeouts: { marker: 5 } });
    const problem = await recorder.settle();
    assert.match(problem, /a marker could not be made: .*ENOENT/);
    assert.equal(recorder.problem(), problem);
    recorder.close();
  });

  test('a marker file that cannot be made makes the record incomplete', async (t) => {
    let child;
    const dir = watchMarkers(t, (path) => write(child, pair(5, path)));
    const ready = await readyRecorder({ timeouts: { marker: 5 } });
    child = ready.child;
    assert.equal(await ready.recorder.settle(), null);
    const markerDir = join(dir, readdirSync(dir)[0]);
    chmodSync(markerDir, 0o500);
    const problem = await ready.recorder.settle();
    chmodSync(markerDir, 0o700);
    assert.match(problem, /a marker could not be made: .*EACCES/);
    assert.equal(ready.recorder.problem(), problem);
    ready.recorder.close();
  });

  test('close() while a marker is awaited ends the wait, and the directory is gone', async (t) => {
    let recorder;
    const dir = watchMarkers(t, () => recorder.close());
    ({ recorder } = await readyRecorder());
    assert.equal(await recorder.settle(), 'the recorder is closed');
    assert.deepEqual(readdirSync(dir), []);
  });

  test('close() right after settle() started leaves no directory', async (t) => {
    const dir = watchMarkers(t, () => {});
    const { recorder } = await readyRecorder();
    const settling = recorder.settle();
    recorder.close();
    assert.equal(await settling, 'the recorder is closed');
    assert.deepEqual(readdirSync(dir), []);
  });

  test('settle() after close() makes no directory', async (t) => {
    const dir = watchMarkers(t, () => assert.fail('no marker is made after close()'));
    const { recorder } = await readyRecorder();
    recorder.close();
    assert.equal(await recorder.settle(), 'the recorder is closed');
    assert.equal(recorder.problem(), 'the recorder is closed');
    assert.deepEqual(readdirSync(dir), []);
  });

  test('two calls at once each get their own markers, and close() removes the one directory', async (t) => {
    let child;
    const markers = [];
    const dir = watchMarkers(t, (path) => {
      markers.push(path);
      write(child, pair(5, path));
    });
    const ready = await readyRecorder({ timeouts: { marker: 5000 } });
    child = ready.child;
    assert.deepEqual(await Promise.all([ready.recorder.settle(), ready.recorder.settle()]), [null, null]);
    assert.equal(markers.length, 4);
    assert.equal(new Set(markers.map((path) => join(path, '..'))).size, 1);
    assert.equal(ready.recorder.problem(), null);
    ready.recorder.close();
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('an incomplete record', () => {
  const cases = [
    ['a lost_events line', JSON.stringify({ type: 'lost_events', count: 148, data: { events: 148 } }), /lost/],
    ['a line that is not JSON', 'Attached 1 probe', /not JSON/],
    ['a line of another type', JSON.stringify({ type: 'printf', data: '17 /work/repo/a.js\n' }), /not a pair/],
    ['a value that is not a pair', JSON.stringify({ type: 'value', data: [17] }), /not a pair/],
    ['a pair of a string and a string', JSON.stringify({ type: 'value', data: ['17', '/work/repo/a.js'] }), /not a pair/],
    // A pair whose number or path the record cannot trust, inside the root or not.
    ['a negative number', pair(-1, `${ROOT}/a.js`), /not a pair/],
    ['a fractional number', pair(1.5, `${ROOT}/a.js`), /not a pair/],
    ['a number too large to read exactly', `{"type":"value","data":[9007199254740993,"${ROOT}/a.js"]}`, /not a pair/],
    ['a number that is not finite', `{"type":"value","data":[1e400,"${ROOT}/a.js"]}`, /not a pair/],
    ['an empty path', pair(17, ''), /not a pair/],
    ['a relative path', pair(17, 'a.js'), /not a pair/],
    ['a name of a file with no path, with a number that is not valid', pair(-1, 'pipe:[42]'), /not a pair/],
    ['a name of a file with no path, with a / in it', pair(17, 'pipe:[42]/a.js'), /not a pair/],
    ['a path that goes up', pair(17, `${ROOT}/../secret`), /not a pair/],
    ['a path with a NUL character', pair(17, `${ROOT}/a\u0000b`), /not a pair/],
    ['a path with an empty part', pair(17, `${ROOT}//a.js`), /not a pair/],
  ];
  for (const [name, line, reason] of cases) {
    test(`begins at ${name}, and stays incomplete`, async (t) => {
      watchMarkers(t, () => assert.fail('no marker is made for an incomplete record'));
      const { child, recorder } = await readyRecorder();
      write(child, pair(17, `${ROOT}/before.js`), line);
      const problem = await problemOf(recorder);
      assert.match(problem, reason);
      write(child, pair(17, `${ROOT}/after.js`), ATTACHED);
      assert.equal(await recorder.settle(), problem);
      assert.equal(recorder.problem(), problem);
      recorder.close();
    });
  }

  test('begins at the end of the program, with its last line of standard error', async () => {
    const { child, recorder } = await readyRecorder();
    child.stderr.write('ERROR: out of memory\n');
    end(child, 1);
    assert.equal(await problemOf(recorder), 'the recorder ended: ERROR: out of memory');
    assert.equal(await recorder.settle(), 'the recorder ended: ERROR: out of memory');
    recorder.close();
  });

  for (const stream of ['stdout', 'stderr']) {
    test(`begins at an error reading the recorder's ${stream}`, async () => {
      const { child, recorder } = await readyRecorder();
      child[stream].destroy(new Error('read EIO'));
      assert.match(await problemOf(recorder), /could not be read: read EIO/);
      recorder.close();
    });

    test(`an error reading the recorder's ${stream} before attached_probes resolves to a problem`, async () => {
      const fake = fakeProgram();
      const opening = openRecorder({ command: ['rec'], uid: 1000, root: ROOT, start: fake.start });
      fake.child[stream].destroy(new Error('read EIO'));
      const opened = await opening;
      assert.match(opened.problem, /could not be read: read EIO/);
    });
  }

  test('keeps the first reason', async () => {
    const { child, recorder } = await readyRecorder();
    write(child, JSON.stringify({ type: 'lost_events', count: 1, data: { events: 1 } }), 'junk');
    const problem = await problemOf(recorder);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recorder.problem(), problem);
    assert.match(problem, /lost/);
    recorder.close();
  });
});

describe('recorder.close', () => {
  test('closes both streams and removes the marker directory', async (t) => {
    let child;
    watchMarkers(t, (path) => write(child, pair(5, path)));
    const ready = await readyRecorder();
    child = ready.child;
    await ready.recorder.settle();
    const markerDir = realpathSync(join(process.env.TMPDIR, readdirSync(process.env.TMPDIR)[0]));
    ready.recorder.close();
    assert.ok(child.stdout.destroyed);
    assert.ok(child.stderr.destroyed);
    assert.ok(child.unrefs > 0);
    assert.ok(!existsSync(markerDir));
  });

  test('a marker directory that close() cannot remove stays for the next close()', async (t) => {
    let child;
    watchMarkers(t, (path) => write(child, pair(5, path)));
    const ready = await readyRecorder();
    child = ready.child;
    assert.equal(await ready.recorder.settle(), null);
    // The directory holds the markers; with no write access, none can go.
    const markerDir = realpathSync(join(process.env.TMPDIR, readdirSync(process.env.TMPDIR)[0]));
    chmodSync(markerDir, 0o500);
    ready.recorder.close();
    assert.ok(existsSync(markerDir));
    assert.ok(child.stdout.destroyed);
    chmodSync(markerDir, 0o700);
    ready.recorder.close();
    assert.ok(!existsSync(markerDir));
  });

  test('lets the process of the gate end while the recorder still runs', { timeout: 20000 }, async (t) => {
    const tmp = tempDir(t, 'ci-cd-recorder-tmp-');
    const pidFile = join(tempDir(t, 'ci-cd-recorder-pid-'), 'pid');
    // The recorder: a node program that writes its pid to a file, prints the
    // attached_probes line, then a pair outside the root every 20 ms. It
    // ignores a failed write, so it outlives the gate, and only a handle that
    // the gate let go of lets the gate end. Its last word, the user id, is
    // not read.
    const recorderScript = [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "process.stdout.on('error', () => {});",
      `process.stdout.write(${JSON.stringify(`${ATTACHED}\n`)});`,
      `setInterval(() => process.stdout.write(${JSON.stringify(`${pair(1, '/elsewhere')}\n`)}), 20);`,
    ].join('\n');
    // The gate: opens the recorder with the real spawn, settles, which makes
    // the marker directory (no marker can arrive, so with a short limit), and
    // closes the recorder. It must then end by itself.
    const gateScript = [
      `import { openRecorder } from ${JSON.stringify(new URL('../lib/recorder.mjs', import.meta.url).href)};`,
      'const command = JSON.parse(process.argv[1]);',
      "const recorder = await openRecorder({ command, uid: 1000, root: '/work/repo', timeouts: { marker: 50 } });",
      "if (typeof recorder.problem === 'string') throw new Error(recorder.problem);",
      'await recorder.settle();',
      'recorder.close();',
    ].join('\n');
    const recorderCommand = [process.execPath, '--input-type=module', '-e', recorderScript];
    const gate = spawn(process.execPath, ['--input-type=module', '-e', gateScript, JSON.stringify(recorderCommand)], {
      env: { ...process.env, TMPDIR: tmp },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    // A gate that does not end fails the test by its time limit; both
    // processes are stopped then too.
    t.after(() => {
      if (gate.exitCode === null) gate.kill();
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
      if (pid && alive(pid)) process.kill(pid);
    });
    const stderr = [];
    gate.stderr.on('data', (chunk) => stderr.push(chunk));
    const code = await new Promise((resolve) => gate.on('close', resolve));
    assert.equal(code, 0, Buffer.concat(stderr).toString());
    assert.deepEqual(readdirSync(tmp), [], 'the marker directory is gone');
    assert.ok(alive(Number(readFileSync(pidFile, 'utf8'))), 'the recorder outlived the gate');
  });
});
