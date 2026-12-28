// The run log (lib/run-log.mjs): the record of a gate result, its append, the
// read of a log, and the totals for each repo and entry point.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { appendRecord, formatTotals, readRunLog, runRecord, totals } from '../lib/run-log.mjs';
import { RunnerError } from '../lib/runner-error.mjs';
import { validateRunRecord } from '../lib/schemas.mjs';
import { tempDir as tempDirWithPrefix } from './temp-dir.mjs';

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);

const tempDir = (t) => tempDirWithPrefix(t, 'ci-cd-run-log-');

function stage(name, fields = {}) {
  return {
    name,
    status: 'pass',
    reason: null,
    seconds: null,
    exit_code: null,
    reran: false,
    cache: null,
    saved_seconds: null,
    from: null,
    units: null,
    ...fields,
  };
}

/** A unit of a stage with units in gate.json. */
function unit(name, cache, seconds, savedSeconds = null) {
  return { name, status: 'pass', cache, seconds, saved_seconds: savedSeconds, reran: false };
}

/** A gate.json whose unit stage has units: `a` ran, `b` and `c` were reused. */
function unitsResult() {
  return gateResult({
    stages: [
      stage('setup', { seconds: 1, exit_code: 0 }),
      stage('unit', {
        seconds: 3,
        exit_code: 0,
        cache: 'ran',
        saved_seconds: 7.5,
        units: [unit('a', 'ran', 3), unit('b', 'reused', 0, 5), unit('c', 'reused', 0, 2.5)],
      }),
    ],
  });
}

/** A gate.json of a full run that ran setup and lint, and reused unit. */
function gateResult(fields = {}) {
  return {
    schema: 'ci-cd-gate/v1',
    mode: 'full',
    commit: SHA,
    started: '2026-12-20T10:00:00.000Z',
    finished: '2026-12-20T10:01:00.000Z',
    verdict: 'pass',
    over_budget: null,
    stages: [
      stage('setup', { seconds: 2.5, exit_code: 0 }),
      stage('lint', { seconds: 4, exit_code: 0, cache: 'ran' }),
      stage('unit', {
        cache: 'reused',
        saved_seconds: 30.2,
        from: { environment: 'h', commit: SHA, finished: '2026-12-19T10:00:00.000Z' },
      }),
      stage('e2e', { status: 'skip', reason: 'none' }),
    ],
    flakes: [],
    quarantined: [],
    coverage: null,
    vulns: null,
    cache: { status: 'on', reason: null, tree: TREE, environment: 'host-1' },
    entry_point: 'hook',
    contradicted: [],
    ...fields,
  };
}

/** The run record `made` as a ci-cd from before units wrote it: no unit counts. */
function fromBeforeUnits(made) {
  return { ...made, stages: made.stages.map(({ units_ran, units_reused, ...rest }) => rest) };
}

/** A record of `repo` and `entryPoint` that finished at `finished`. */
function record(repo, entryPoint, finished = '2026-12-20T10:01:00.000Z') {
  return runRecord(gateResult({ entry_point: entryPoint, finished }), repo);
}

describe('runRecord', () => {
  test('holds the fields of the run and of each stage, and its schema accepts it', async () => {
    const made = runRecord(gateResult(), 'app');
    assert.deepEqual(made, {
      schema: 'ci-cd-run/v1',
      finished: '2026-12-20T10:01:00.000Z',
      repo: 'app',
      entry_point: 'hook',
      mode: 'full',
      commit: SHA,
      tree: TREE,
      environment: 'host-1',
      verdict: 'pass',
      cache: { status: 'on', reason: null },
      stages: [
        {
          name: 'setup',
          status: 'pass',
          cache: null,
          seconds: 2.5,
          saved_seconds: null,
          units_ran: null,
          units_reused: null,
        },
        {
          name: 'lint',
          status: 'pass',
          cache: 'ran',
          seconds: 4,
          saved_seconds: null,
          units_ran: null,
          units_reused: null,
        },
        {
          name: 'unit',
          status: 'pass',
          cache: 'reused',
          seconds: null,
          saved_seconds: 30.2,
          units_ran: null,
          units_reused: null,
        },
        {
          name: 'e2e',
          status: 'skip',
          cache: null,
          seconds: null,
          saved_seconds: null,
          units_ran: null,
          units_reused: null,
        },
      ],
    });
    assert.deepEqual(await validateRunRecord(made), []);
  });

  test('counts the units that ran and that were reused of a stage with units', async () => {
    const made = runRecord(unitsResult(), 'app', ['unit']);
    assert.deepEqual(made.stages, [
      {
        name: 'setup',
        status: 'pass',
        cache: null,
        seconds: 1,
        saved_seconds: null,
        units_ran: null,
        units_reused: null,
      },
      {
        name: 'unit',
        status: 'pass',
        cache: 'ran',
        seconds: 3,
        saved_seconds: 7.5,
        units_ran: 1,
        units_reused: 2,
      },
    ]);
    assert.deepEqual(await validateRunRecord(made), []);
  });

  test('of a stage that failed before it had its list of units, counts 0 and 0', () => {
    const made = runRecord(gateResult({ stages: [stage('unit', { status: 'fail', units: [] })] }), 'app', ['unit']);
    assert.equal(made.stages[0].units_ran, 0);
    assert.equal(made.stages[0].units_reused, 0);
  });

  test('of a stage with units that did not start, counts 0 and 0; a stage without units has null', async () => {
    const stages = [stage('unit', { status: 'not_run', units: null }), stage('integration', { status: 'not_run' })];
    const made = runRecord(gateResult({ stages }), 'app', ['unit']);
    assert.deepEqual(
      made.stages.map((each) => [each.name, each.units_ran, each.units_reused]),
      [
        ['unit', 0, 0],
        ['integration', null, null],
      ],
    );
    assert.deepEqual(await validateRunRecord(made), []);
  });

  test('its schema accepts a record from before units, and refuses a count that is no whole number', async () => {
    const made = runRecord(gateResult(), 'app');
    assert.deepEqual(await validateRunRecord(fromBeforeUnits(made)), []);
    for (const count of [-1, 1.5, '1']) {
      const bad = { ...made, stages: [{ ...made.stages[0], units_ran: count }] };
      assert.notDeepEqual(await validateRunRecord(bad), [], JSON.stringify(count));
    }
  });

  test('of a failed run with no commit and the cache off', async () => {
    const made = runRecord(
      gateResult({
        commit: null,
        verdict: 'fail',
        cache: { status: 'off', reason: 'not clean', tree: null, environment: 'host-1' },
      }),
      'app',
    );
    assert.equal(made.verdict, 'fail');
    assert.deepEqual(made.cache, { status: 'off', reason: 'not clean' });
    assert.equal(made.tree, null);
    assert.deepEqual(await validateRunRecord(made), []);
  });

  test('its schema refuses a repo name that .ci-cd.json refuses: empty or only spaces', async () => {
    for (const repo of ['', '   ', '\n']) {
      assert.notDeepEqual(await validateRunRecord(runRecord(gateResult(), repo)), [], JSON.stringify(repo));
    }
  });
});

describe('appendRecord', () => {
  test('appends one line to <dir>/<repo>.jsonl, and makes the directory', async (t) => {
    const dir = join(tempDir(t), 'runs', 'deep');
    const failures = [];
    const onFailure = (path, error) => failures.push({ path, error });
    await appendRecord(dir, record('app', 'hook'), onFailure);
    await appendRecord(dir, record('app', 'bl'), onFailure);
    assert.deepEqual(failures, []);
    const lines = readFileSync(join(dir, 'app.jsonl'), 'utf8').split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[2], '');
    assert.deepEqual(
      lines.slice(0, 2).map((line) => JSON.parse(line).entry_point),
      ['hook', 'bl'],
    );
  });

  test('after a partial last line with no newline, starts the record on a line of its own', async (t) => {
    const dir = tempDir(t);
    const path = join(dir, 'app.jsonl');
    writeFileSync(path, `${JSON.stringify(record('app', 'hook'))}\n{"schema":"ci-cd-run/v1","fin`);
    await appendRecord(dir, record('app', 'bl'), () => assert.fail('no failure'));
    const { records, skipped } = await readRunLog(dir);
    assert.equal(skipped, 1);
    assert.deepEqual(
      records.map((item) => item.entry_point),
      ['hook', 'bl'],
    );
    assert.ok(readFileSync(path, 'utf8').endsWith('\n'));
  });

  test('runs that append long records at the same time each leave one whole record', async (t) => {
    const dir = tempDir(t);
    // A record longer than one write: Node writes it in parts.
    const long = (index) => record('app', `${index}${'\u0001'.repeat(100_000)}`);
    const failures = [];
    await Promise.all(
      Array.from({ length: 8 }, (_, index) => appendRecord(dir, long(index), (path, error) => failures.push(error))),
    );
    assert.deepEqual(failures, []);
    const { records, skipped } = await readRunLog(dir);
    assert.equal(skipped, 0);
    assert.deepEqual(records.map((item) => item.entry_point[0]).sort(), ['0', '1', '2', '3', '4', '5', '6', '7']);
    // The lock file stays: only the lock on it comes and goes.
    assert.deepEqual(readdirSync(dir).sort(), ['app.jsonl', 'app.jsonl.lock']);
  });

  test('a run whose append fails part way costs only its own record, also among runs that append at once', async (t) => {
    const dir = tempDir(t);
    // The failed append: a partial record with no newline.
    writeFileSync(join(dir, 'app.jsonl'), '{"schema":"ci-cd-run/v1","fin');
    await Promise.all(
      ['hook', 'bl', 'command'].map((entry) => appendRecord(dir, record('app', entry), () => assert.fail())),
    );
    const { records, skipped } = await readRunLog(dir);
    assert.equal(skipped, 1);
    assert.deepEqual(records.map((item) => item.entry_point).sort(), ['bl', 'command', 'hook']);
  });

  test('keeps a repo name with a slash inside the directory', async (t) => {
    const dir = tempDir(t);
    await appendRecord(dir, record('../a/b', 'hook'), () => assert.fail('no failure'));
    assert.equal(JSON.parse(readFileSync(join(dir, '..-a-b.jsonl'), 'utf8')).repo, '../a/b');
  });

  test('reports a directory that cannot be written to onFailure, and throws nothing', async (t) => {
    if (process.getuid?.() === 0) return t.skip('root ignores the mode');
    const dir = join(tempDir(t), 'read-only');
    // Empty, so the temp dir's removal needs no write to it.
    mkdirSync(dir, { mode: 0o555 });
    const failures = [];
    await appendRecord(dir, record('app', 'hook'), (path, error) => failures.push({ path, error }));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].path, join(dir, 'app.jsonl'));
    assert.equal(failures[0].error.code, 'EACCES');
  });
});

describe('readRunLog', () => {
  test('reads every .jsonl file, and skips a line that is not JSON or not a record', async (t) => {
    const dir = tempDir(t);
    const lines = (...records) =>
      records.map((item) => `${typeof item === 'string' ? item : JSON.stringify(item)}\n`).join('');
    writeFileSync(join(dir, 'a.jsonl'), lines(record('a', 'hook'), '{ not json', record('a', 'bl')));
    writeFileSync(join(dir, 'b.jsonl'), `${lines(record('b', 'hook'), { schema: 'ci-cd-run/v1' })}\n`);
    writeFileSync(join(dir, 'notes.txt'), lines('not a log'));
    const { records, skipped } = await readRunLog(dir);
    assert.equal(skipped, 2);
    assert.deepEqual(
      records.map((item) => `${item.repo}:${item.entry_point}`),
      ['a:hook', 'a:bl', 'b:hook'],
    );
  });

  test('fails with a message that names the path when the log or one of its files cannot be read', async (t) => {
    // A RunnerError: bin/ci prints it as one `ci-cd:` line, with no stack trace.
    const failsWith = (start) => (error) => error instanceof RunnerError && error.message.startsWith(start);
    const notDir = join(tempDir(t), 'file');
    writeFileSync(notDir, '');
    await assert.rejects(readRunLog(notDir), failsWith(`stats: cannot read the run log ${notDir}: ENOTDIR`));
    const dir = tempDir(t);
    mkdirSync(join(dir, 'x.jsonl'));
    await assert.rejects(readRunLog(dir), failsWith(`stats: cannot read the run log ${join(dir, 'x.jsonl')}: EISDIR`));
  });

  test('skips a record whose finished has the shape of a time but is no real time', async (t) => {
    const dir = tempDir(t);
    const impossible = ['2025-19-00T99:00:00.000Z', '2025-02-31T00:00:00.000Z'];
    const lines = [...impossible.map((finished) => record('a', 'hook', finished)), record('a', 'bl')];
    writeFileSync(join(dir, 'a.jsonl'), lines.map((item) => `${JSON.stringify(item)}\n`).join(''));
    const { records, skipped } = await readRunLog(dir);
    assert.equal(skipped, 2);
    assert.deepEqual(
      records.map((item) => item.entry_point),
      ['bl'],
    );
    assert.deepEqual(totals(records, { since: new Date('2030-01-01T00:00:00.000Z') }), []);
  });

  test('has no record and skips none when the directory is missing', async (t) => {
    assert.deepEqual(await readRunLog(join(tempDir(t), 'none')), { records: [], skipped: 0 });
  });
});

describe('totals', () => {
  const records = [
    record('b', 'hook'),
    record('a', 'hook'),
    record('a', 'bl', '2026-12-01T00:00:00.000Z'),
    record('a', 'hook', '2026-11-30T23:59:59.999Z'),
  ];

  test('adds up the runs, the stages that ran and were reused, and their seconds, for each repo and entry point', () => {
    const counts = { units_ran: 0, units_reused: 0 };
    assert.deepEqual(totals(records), [
      {
        repo: 'a',
        entry_point: 'bl',
        runs: 1,
        stages_ran: 2,
        seconds_ran: 6.5,
        stages_reused: 1,
        seconds_saved: 30.2,
        ...counts,
      },
      {
        repo: 'a',
        entry_point: 'hook',
        runs: 2,
        stages_ran: 4,
        seconds_ran: 13,
        stages_reused: 2,
        seconds_saved: 60.4,
        ...counts,
      },
      {
        repo: 'b',
        entry_point: 'hook',
        runs: 1,
        stages_ran: 2,
        seconds_ran: 6.5,
        stages_reused: 1,
        seconds_saved: 30.2,
        ...counts,
      },
    ]);
  });

  test('adds up the units, and the seconds saved of a stage with units whose cache is ran', () => {
    const withUnits = runRecord(unitsResult(), 'app', ['unit']);
    const [row] = totals([withUnits, withUnits]);
    assert.deepEqual(row, {
      repo: 'app',
      entry_point: 'hook',
      runs: 2,
      stages_ran: 4,
      seconds_ran: 8,
      stages_reused: 0,
      seconds_saved: 15,
      units_ran: 2,
      units_reused: 4,
    });
  });

  test('counts a record from before units as 0 units ran and 0 reused', () => {
    const made = runRecord(unitsResult(), 'app', ['unit']);
    const [row] = totals([fromBeforeUnits(made), made]);
    assert.equal(row.units_ran, 1);
    assert.equal(row.units_reused, 2);
  });

  test('with since, counts only the runs that finished at or after it', () => {
    const rows = totals(records, { since: new Date('2026-12-01T00:00:00.000Z') });
    assert.deepEqual(
      rows.map((row) => `${row.repo}:${row.entry_point}:${row.runs}`),
      ['a:bl:1', 'a:hook:1', 'b:hook:1'],
    );
  });

  test('of no record is no row', () => {
    assert.deepEqual(totals([]), []);
  });
});

describe('formatTotals', () => {
  test('prints a header and one aligned line for each row', () => {
    const rows = totals([record('app', 'hook'), runRecord(unitsResult(), 'bl', ['unit'])]);
    assert.deepEqual(formatTotals(rows), [
      'repo  entry point  runs  stages ran  seconds ran  stages reused  seconds saved  units ran  units reused',
      'app   hook            1           2          6.5              1           30.2          0             0',
      'bl    hook            1           2            4              0            7.5          1             2',
    ]);
  });

  test('prints nothing for no row', () => {
    assert.deepEqual(formatTotals([]), []);
  });

  test('prints one line for each row of more rows than a call takes arguments', () => {
    const rows = totals(Array.from({ length: 150_000 }, (_, index) => record('app', `entry-${index}`)));
    const lines = formatTotals(rows);
    assert.equal(lines.length, 150_001);
    assert.equal(new Set(lines.map((line) => line.length)).size, 1);
  });

  test('keeps each row on one line when a repo or an entry point holds a line break', () => {
    const rows = totals([record('a\nb', 'hook\r\nx'), record('app', 'bl')]);
    const lines = formatTotals(rows);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => !/[\n\r]/.test(line)));
    assert.ok(
      lines.some((line) => line.startsWith('a\\u000ab  hook\\u000d\\u000ax ')),
      lines.join('\n'),
    );
    // The JSON rows keep the values as they are.
    assert.deepEqual(
      rows.map((row) => row.repo),
      ['a\nb', 'app'],
    );
  });
});
