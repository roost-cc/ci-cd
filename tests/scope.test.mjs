// lib/scope.mjs: a command in a systemd user scope of its own, the scope's
// number, the check whether the machine can start a scope, and the stop of
// every scope of a run. The cases that start a scope run only where
// canScope() is ok, so the suite passes on a machine with no user systemd.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { canScope, runId, SCOPE_FLAGS, scopeName, spawnInScope, stopScopes } from '../lib/scope.mjs';
import { alive } from './alive.mjs';
import { tempDir } from './temp-dir.mjs';

// Skips the test `t` with the reason when the machine cannot start a scope.
// Returns true when the test can go on.
async function needsScope(t) {
  const check = await canScope();
  if (!check.ok) t.skip(`no user scope: ${check.why}`);
  return check.ok;
}

// Runs `command` in the scope `name` and resolves to its exit code, its
// standard output and error as text, and the scope's number.
function runInScope(name, command, { cwd = process.cwd(), env = process.env } = {}) {
  const { child, number } = spawnInScope(name, command, { cwd, env });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  return Promise.all([exited, number]).then(([code, scope]) => ({
    code,
    stdout: Buffer.concat(stdout).toString(),
    stderr: Buffer.concat(stderr).toString(),
    scope,
  }));
}

describe('scopeName', () => {
  test('names a scope by the run and its count', () => {
    assert.equal(scopeName('0123456789ab', 3), 'ci-cd-0123456789ab-3');
  });

  test('a run id is 12 hex digits, new each time', () => {
    assert.match(runId(), /^[0-9a-f]{12}$/);
    assert.notEqual(runId(), runId());
  });
});

describe('spawnInScope', () => {
  test('two commands at once get two numbers, each the inode of its own cgroup', async (t) => {
    if (!(await needsScope(t))) return;
    const run = runId();
    t.after(() => stopScopes(run));
    // Each command prints its cgroup path and that directory's inode; the
    // scope is gone when the command ends, so the command reads the inode.
    // The sleep keeps both commands running at the same time.
    const command =
      'IFS=: read -r _ _ path </proc/self/cgroup; echo "$path"; stat -c %i "/sys/fs/cgroup$path"; sleep 0.3';
    const [a, b] = await Promise.all([
      runInScope(scopeName(run, 1), command),
      runInScope(scopeName(run, 2), command),
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const [pathA, inodeA] = a.stdout.trim().split('\n');
    const [pathB, inodeB] = b.stdout.trim().split('\n');
    assert.match(pathA, new RegExp(`/${scopeName(run, 1)}\\.scope$`));
    assert.match(pathB, new RegExp(`/${scopeName(run, 2)}\\.scope$`));
    assert.match(a.scope, /^[0-9]+$/);
    assert.match(b.scope, /^[0-9]+$/);
    assert.notEqual(a.scope, b.scope);
    assert.equal(a.scope, inodeA);
    assert.equal(b.scope, inodeB);
  });

  test('a command that ends at once still gives its number', async (t) => {
    if (!(await needsScope(t))) return;
    const run = runId();
    t.after(() => stopScopes(run));
    const result = await runInScope(scopeName(run, 1), 'true');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.scope, /^[0-9]+$/);
  });

  test('the command text, its environment, its directory, exit code and output pass unchanged', async (t) => {
    if (!(await needsScope(t))) return;
    const run = runId();
    t.after(() => stopScopes(run));
    const cwd = realpathSync(tempDir(t, 'ci-cd-scope-'));
    const env = { PATH: process.env.PATH, CI_SCOPE_VALUE: 'from the caller' };
    for (const name of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'HOME']) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const command = 'printf "%s|%s|%s\\n" "$CI_SCOPE_VALUE" "$PWD" \'$NAME\'; echo oops >&2; exit 7';
    const result = await runInScope(scopeName(run, 1), command, { cwd, env });
    assert.equal(result.code, 7);
    assert.equal(result.stdout, `from the caller|${cwd}|$NAME\n`);
    assert.equal(result.stderr, 'oops\n');
    assert.match(result.scope, /^[0-9]+$/);
  });

  test('the number is null when the pipe gives none', async (t) => {
    const env = { PATH: tempDir(t, 'ci-cd-no-path-') };
    const { child, number } = spawnInScope(scopeName(runId(), 1), 'true', { cwd: process.cwd(), env });
    child.on('error', () => {});
    assert.equal(await number, null);
  });

  // A systemd-run on PATH that writes FAKE_PIPE to descriptor 3 and exits 0.
  const pipeWriter = (t) => {
    const dir = tempDir(t, 'ci-cd-pipe-');
    writeFileSync(join(dir, 'systemd-run'), '#!/bin/sh\nprintf "%s" "$FAKE_PIPE" >&3\n', { mode: 0o755 });
    return dir;
  };

  // [what the pipe gives, the number]: only one decimal number on one line is a number.
  const pipes = [
    ['nothing', '', null],
    ['a number and a line break', '123\n', '123'],
    ['a number', '123', '123'],
    ['zero', '0\n', '0'],
    ['a word', 'oops\n', null],
    ['two numbers on two lines', '12\n34\n', null],
    ['a word before a number', 'oops\n12\n', null],
    ['a negative number', '-1\n', null],
    ['a fraction', '1.5\n', null],
    ['a leading zero', '0009\n', null],
    ['a number with a space', ' 12\n', null],
  ];
  for (const [name, text, want] of pipes) {
    test(`the number of a pipe that gives ${name} is ${want}`, async (t) => {
      const env = { PATH: pipeWriter(t), FAKE_PIPE: text };
      const { child, number } = spawnInScope(scopeName(runId(), 1), 'true', { cwd: process.cwd(), env });
      assert.ok(child);
      assert.equal(await number, want);
    });
  }

  test('the number is null when reading the pipe fails', async (t) => {
    const env = { PATH: pipeWriter(t), FAKE_PIPE: '123\n' };
    const { child, number } = spawnInScope(scopeName(runId(), 1), 'true', { cwd: process.cwd(), env });
    child.stdio[3].destroy(new Error('read EIO'));
    assert.equal(await number, null);
  });
});

describe('a scope command that spawn refuses at once', () => {
  test('canScope says why, spawnInScope gives no child and no number, and stopScopes resolves', async (t) => {
    // A link to itself makes spawn throw ELOOP at once, where a missing
    // program comes as an event. canScope keeps its result for the process,
    // so the case runs in a child process with that PATH.
    const dir = tempDir(t, 'ci-cd-loop-');
    for (const name of ['systemd-run', 'systemctl']) symlinkSync(name, join(dir, name));
    const script = [
      `import { canScope, spawnInScope, stopScopes } from ${JSON.stringify(new URL('../lib/scope.mjs', import.meta.url).href)};`,
      'const check = await canScope();',
      "const scoped = spawnInScope('ci-cd-loop-1', 'true', { cwd: process.cwd(), env: process.env });",
      'const number = await scoped.number;',
      "await stopScopes('loop');",
      'process.stdout.write(JSON.stringify({ check, child: scoped.child, error: scoped.error?.code, number }));',
    ].join('\n');
    const printed = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { PATH: dir },
      encoding: 'utf8',
    });
    const { check, child, error, number } = JSON.parse(printed);
    assert.equal(check.ok, false);
    assert.match(check.why, /ELOOP/);
    assert.equal(child, null);
    assert.equal(error, 'ELOOP');
    assert.equal(number, null);
  });
});

describe('canScope', () => {
  test('says why when systemd-run is not on PATH', async (t) => {
    // canScope keeps its result for the process, so the case runs in a child
    // process with an empty PATH.
    const dir = tempDir(t, 'ci-cd-no-path-');
    // The child also runs the same scope with a sync spawn, as the case below
    // does in this process, so the case below agrees with canScope here too.
    const script = [
      "import { spawnSync } from 'node:child_process';",
      `import { canScope, SCOPE_FLAGS } from ${JSON.stringify(new URL('../lib/scope.mjs', import.meta.url).href)};`,
      "const direct = spawnSync('systemd-run', [...SCOPE_FLAGS, '--', 'true']);",
      'const check = await canScope();',
      'process.stdout.write(JSON.stringify({ check, direct: { status: direct.status, code: direct.error?.code } }));',
    ].join('\n');
    const printed = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { PATH: dir },
      encoding: 'utf8',
    });
    const { check, direct } = JSON.parse(printed);
    assert.equal(check.ok, false);
    assert.match(check.why, /systemd-run/);
    assertCheckAgrees(check, direct);
  });

  test('is ok exactly when a scope that runs true exits 0', async (t) => {
    const direct = spawnSync('systemd-run', [...SCOPE_FLAGS, '--', 'true']);
    const check = await canScope();
    assertCheckAgrees(check, { status: direct.status, code: direct.error?.code });
    if (!check.ok) t.diagnostic(`no user scope: ${check.why}`);
  });
});

describe('stopScopes', () => {
  test('ends a process that a scoped command left running', async (t) => {
    if (!(await needsScope(t))) return;
    const run = runId();
    t.after(() => stopScopes(run));
    const dir = tempDir(t, 'ci-cd-scope-');
    // The command starts a sleep in the background, prints its pid and ends.
    const result = await runInScope(scopeName(run, 1), 'sleep 300 >/dev/null 2>&1 & echo $!', { cwd: dir });
    assert.equal(result.code, 0, result.stderr);
    const pid = Number(result.stdout.trim());
    assert.ok(alive(pid), 'the sleep runs before the stop');
    await stopScopes(run);
    const until = Date.now() + 10000;
    while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!alive(pid), 'the sleep is gone after the stop');
  });

  test('resolves when no scope matches', async () => {
    await stopScopes(runId());
  });
});

// Asserts that the result `check` of canScope agrees with `direct`, the exit
// status and the spawn error's code of the same scope run with a sync spawn.
// The two calls word an error each in their own way, and an error line can
// name something that differs between two runs, so a failed check is compared
// only on what both share: a reason of one line, which names the spawn
// error's code when systemd-run could not start.
function assertCheckAgrees(check, direct) {
  assert.equal(check.ok, direct.status === 0);
  if (check.ok) return;
  assert.match(check.why, /\S/);
  assert.doesNotMatch(check.why, /\n/);
  if (direct.code) assert.ok(check.why.includes(direct.code), check.why);
}
