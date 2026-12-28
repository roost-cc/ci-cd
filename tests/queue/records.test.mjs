import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import {
  gateVerdict,
  jobRecord,
  notReproducible,
  publishPending,
  readGate,
  readRecords,
  rejectedRecord,
  writeJsonAtomic,
  writeRecord,
} from '../../lib/queue/records.mjs';
import { JOB_ID, validateQueueRecord, validateQueueRequest } from '../../lib/schemas.mjs';
import { createRemotes } from './helpers.mjs';

// The example record of README "The record", with values for its placeholders.
const EXAMPLE = JSON.parse(await readFile(new URL('./fixtures/record.json', import.meta.url), 'utf8'));

let setup;
before(async () => {
  setup = await createRemotes([]);
});
after(() => setup.cleanup());

test('fixtures/record.json, the example record of the README, matches the record schema', async () => {
  assert.deepEqual(await validateQueueRecord(EXAMPLE), []);
});

test('a record that leaves out a property fails and names it', async () => {
  const repo = Object.keys(EXAMPLE.repos[0]).map((key) => ['repos', 0, key]);
  for (const path of [...Object.keys(EXAMPLE).map((key) => [key]), ...repo]) {
    const record = structuredClone(EXAMPLE);
    const parent = path.slice(0, -1).reduce((object, key) => object[key], record);
    delete parent[path.at(-1)];
    const name = path
      .map((key) => (typeof key === 'number' ? `[${key}]` : key))
      .join('.')
      .replace('.[', '[');
    assert.match(
      (await validateQueueRecord(record)).join('\n'),
      new RegExp(`^${RegExp.escape(name)}: is required`, 'm'),
    );
  }
});

test('a record whose gate.json fails the gate schema fails', async () => {
  const record = structuredClone(EXAMPLE);
  delete record.repos[0].gate.stages;
  assert.match((await validateQueueRecord(record)).join('\n'), /^repos\[0\]\.gate\.stages: is required/m);
});

// Each kind of gate.json the gate can leave: how to make it, and the error it gives (null: it passes).
const GATE_FILES = {
  missing: { make: async () => {}, error: /^alpha: the gate wrote no gate\.json$/ },
  'a directory': { make: (path) => mkdir(path), error: /^alpha: could not read gate\.json: EISDIR/ },
  'not JSON': { make: (path) => writeFile(path, '{'), error: /^alpha: gate\.json is not JSON: / },
  'not a gate result': {
    make: (path) => writeFile(path, '{"schema":"ci-cd-gate/v1"}'),
    error: /^alpha: gate\.json is not a gate result: /,
  },
  valid: { make: (path) => writeFile(path, JSON.stringify(EXAMPLE.repos[0].gate)), error: null },
  // The same schema name, from a ci-cd that wrote no result cache fields.
  'from a ci-cd before the result cache': {
    make: (path) => {
      const { cache, entry_point, contradicted, stages, ...older } = EXAMPLE.repos[0].gate;
      older.stages = stages.map(({ cache, saved_seconds, from, ...stage }) => stage);
      return writeFile(path, JSON.stringify(older));
    },
    error: null,
  },
};

for (const [kind, { make, error }] of Object.entries(GATE_FILES)) {
  test(`a gate.json that is ${kind} gives the job's verdict ${error ? 'error' : 'pass'}, and readGate does not throw`, async () => {
    const dir = join(setup.dir, 'gates', kind.replaceAll(' ', '-'));
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'gate.json');
    await make(path);
    const result = await readGate('alpha', path);
    const verdict = gateVerdict([result]);
    if (error) {
      assert.equal(verdict.verdict, 'error');
      assert.match(verdict.error, error);
    } else assert.deepEqual(verdict, { verdict: 'pass', error: null });
  });
}

test('a landing is landed or partial, and a step is pending, pushed or refused', async () => {
  const sha = (digit) => digit.repeat(40);
  const step = (repo, state) => ({ repo, old_main: sha('1'), new: sha('2'), state });
  const landing = (state, steps) => ({ ...EXAMPLE, kind: 'landing', landing: { state, steps } });
  const rolledForward = [step('alpha', 'pushed'), step('beta', 'refused'), step('beta', 'pushed')];
  assert.deepEqual(await validateQueueRecord(landing('landed', rolledForward)), []);
  assert.deepEqual(await validateQueueRecord(landing('landed', [])), []);
  const partial = landing('partial', [step('alpha', 'pushed'), step('beta', 'refused')]);
  assert.deepEqual(await validateQueueRecord({ ...partial, verdict: 'fail' }), []);
  assert.match(
    (await validateQueueRecord(landing('stopped', [step('alpha', 'pushed')]))).join('\n'),
    /^landing\.state: must be one of landed, partial/m,
  );
  assert.match(
    (await validateQueueRecord(landing('landed', [step('alpha', 'skipped')]))).join('\n'),
    /^landing\.steps\[0\]\.state: must be one of pending, pushed, refused/m,
  );
});

test('a rejected record matches the record schema', async () => {
  const record = rejectedRecord({
    job: EXAMPLE.job,
    kind: null,
    error: 'the reason',
    started: new Date(0),
    finished: new Date(1),
    repos: [{ name: 'ci-cd', requested: null }],
  });
  assert.deepEqual(await validateQueueRecord(record), []);
  assert.equal(record.verdict, 'rejected');
});

test('a job ID is a ULID in its canonical form', () => {
  assert.ok(JOB_ID.test('01JF0000000000000000000001'));
  for (const id of [
    '01jf0000000000000000000001',
    '01JF000000000000000000000',
    '01JF00000000000000000000IL',
    '81JF0000000000000000000001',
    'x/01JF0000000000000000000001',
  ]) {
    assert.ok(!JOB_ID.test(id), id);
  }
});

test('the request schema takes a kind and a list of repos, and nothing else', async () => {
  assert.deepEqual(await validateQueueRequest({ kind: 'landing', repos: ['a', 'b'] }), []);
  assert.match(
    (await validateQueueRequest({ kind: 'merge', repos: ['a'] })).join('\n'),
    /^kind: must be one of test-only, landing, audit, repro/m,
  );
  assert.match(
    (await validateQueueRequest({ kind: 'landing', repos: [] })).join('\n'),
    /^repos: must NOT have fewer than 1 items/m,
  );
  assert.match(
    (await validateQueueRequest({ kind: 'landing', repos: ['a', 'a'] })).join('\n'),
    /^repos: must NOT have duplicate items/m,
  );
  assert.match((await validateQueueRequest({ kind: 'landing' })).join('\n'), /^repos: is required/m);
  assert.match(
    (await validateQueueRequest({ kind: 'landing', repos: ['a'], why: 1 })).join('\n'),
    /^why: is not allowed here/m,
  );
});

test('the kind audit is a request kind, and a record takes every request kind and no other', async () => {
  assert.deepEqual(await validateQueueRequest({ kind: 'audit', repos: ['a'] }), []);
  assert.deepEqual(await validateQueueRecord({ ...EXAMPLE, kind: 'audit' }), []);
  assert.deepEqual(await validateQueueRecord({ ...EXAMPLE, kind: null }), []);
  assert.match((await validateQueueRecord({ ...EXAMPLE, kind: 'nightly' })).join('\n'), /^kind: /m);
  // The request schema holds the one list of kinds.
  const schema = JSON.parse(await readFile(new URL('../../schema/ci-cd-queue-record.schema.json', import.meta.url)));
  assert.deepEqual(schema.properties.kind.anyOf, [
    { $ref: 'https://example.invalid/ci-cd-queue-request.schema.json#/properties/kind' },
    { type: 'null' },
  ]);
});

test('a repro request names the job it reproduces, and no other request names one', async () => {
  const job = EXAMPLE.job;
  assert.deepEqual(await validateQueueRequest({ kind: 'repro', repos: ['a'], reproduces: job }), []);
  assert.deepEqual(await validateQueueRequest({ kind: 'repro', repos: ['a'] }), [
    'reproduces: is required: a repro request names the job it runs again in reproduces',
  ]);
  for (const kind of ['test-only', 'landing', 'audit']) {
    assert.deepEqual(await validateQueueRequest({ kind, repos: ['a'], reproduces: job }), [
      'reproduces: only a repro request names a job in reproduces',
    ]);
  }
  assert.match(
    (await validateQueueRequest({ kind: 'repro', repos: ['a'], reproduces: 'not-a-job' })).join('\n'),
    /^reproduces: must match pattern/m,
  );
});

test('every record holds reproduces: a job ID for a repro job, and null for every other', async () => {
  assert.deepEqual(await validateQueueRecord({ ...EXAMPLE, kind: 'repro', reproduces: EXAMPLE.job }), []);
  assert.match(
    (await validateQueueRecord({ ...EXAMPLE, reproduces: 'not-a-job' })).join('\n'),
    /^reproduces: must match pattern/m,
  );
  const fields = { job: EXAMPLE.job, verdict: 'error', started: new Date(0), finished: new Date(1), repos: [] };
  assert.equal(jobRecord({ ...fields, kind: 'test-only' }).reproduces, null);
  const repro = jobRecord({ ...fields, kind: 'repro', reproduces: EXAMPLE.job });
  assert.equal(repro.reproduces, EXAMPLE.job);
  assert.deepEqual(await validateQueueRecord(repro), []);
  const rejected = rejectedRecord({ ...fields, kind: 'repro', error: 'the reason' });
  assert.equal(rejected.reproduces, null);
  assert.deepEqual(await validateQueueRecord(rejected), []);
});

test('repro_rejects_record_with_image_and_no_gate_result: notReproducible says why each record that ran no gate cannot run again', async () => {
  const [repo] = EXAMPLE.repos;
  const second = { ...repo, name: 'second' };
  const ran = (why) =>
    why && `job ${EXAMPLE.job} ran no gate, so there is nothing to reproduce: ${why} (verdict ${EXAMPLE.verdict})`;
  // [the record's shape, the record, why it cannot run again (null: it can)]
  const cases = [
    ['every repo has a gate result', EXAMPLE, null],
    ['some repos have a gate result', { ...EXAMPLE, repos: [repo, { ...second, gate: null }] }, null],
    [
      'a repo has no candidate',
      { ...EXAMPLE, repos: [{ ...repo, candidate: null, tree: null }] },
      'ci-cd has no candidate',
    ],
    ['no image', { ...EXAMPLE, image: null }, 'the record has no image'],
    [
      'an image and candidates, and no gate result',
      {
        ...EXAMPLE,
        repos: [
          { ...repo, gate: null },
          { ...second, gate: null },
        ],
      },
      'no repo has a gate result',
    ],
    ['no repos (emptySourceRecordCannotReproduce)', { ...EXAMPLE, repos: [] }, 'the record has no repos'],
  ];
  for (const [shape, record, why] of cases) {
    assert.deepEqual(await validateQueueRecord(record), [], shape);
    assert.equal(notReproducible(record), ran(why), shape);
  }
});

test('readRecords gives no record for a missing directory, and every record in job-ID order', async () => {
  const dir = join(setup.dir, 'read-records');
  assert.deepEqual(await readRecords(dir), []);
  const ids = ['01JF0000000000000000000003', '01JF0000000000000000000001', '01JF0000000000000000000002'];
  for (const job of ids) await writeJsonAtomic(join(dir, `${job}.json`), { ...EXAMPLE, job });
  // A publish marker is not a record.
  await writeFile(join(dir, `${ids[0]}.unpublished`), '');
  assert.deepEqual(
    (await readRecords(dir)).map(({ job }) => job),
    [...ids].sort(),
  );
});

test('the atomic write leaves the file and no temporary file', async () => {
  const path = join(setup.dir, 'atomic', 'value.json');
  await writeJsonAtomic(path, { a: 1 });
  await writeJsonAtomic(path, { a: 2 });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { a: 2 });
  assert.deepEqual(await readdir(join(setup.dir, 'atomic')), ['value.json']);
});

test('a failed publish keeps the marker, and the next poll publishes the record and removes it', async () => {
  const { config, publishDir } = setup;
  const record = { ...EXAMPLE, job: '01JF0000000000000000000002' };
  const lines = [];
  const log = (line) => lines.push(line);
  await writeFile(join(publishDir, 'fail'), '');
  await writeRecord(config, record, { log });
  assert.deepEqual(await readdir(config.records_dir), [`${record.job}.json`, `${record.job}.unpublished`]);
  assert.deepEqual(JSON.parse(await readFile(join(config.records_dir, `${record.job}.json`), 'utf8')), record);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    new RegExp(
      `^job ${record.job}: the publish command exited 1; the next poll runs it again:\npublish-record: told to fail$`,
    ),
  );

  // Still failing: the marker stays.
  await publishPending(config, { log });
  assert.ok((await readdir(config.records_dir)).includes(`${record.job}.unpublished`));
  assert.deepEqual(await readdir(publishDir), ['fail']);

  await rm(join(publishDir, 'fail'));
  await publishPending(config, { log });
  assert.deepEqual(await readdir(config.records_dir), [`${record.job}.json`]);
  assert.deepEqual(JSON.parse(await readFile(join(publishDir, `${record.job}.json`), 'utf8')), record);
});

test('a publish command that cannot start keeps the marker', async () => {
  const config = {
    ...setup.config,
    records_dir: join(setup.dir, 'no-command'),
    publish_command: [join(setup.dir, 'missing')],
  };
  const lines = [];
  await writeRecord(config, { ...EXAMPLE }, { log: (line) => lines.push(line) });
  assert.ok((await readdir(config.records_dir)).includes(`${EXAMPLE.job}.unpublished`));
  assert.match(lines[0], /the publish command did not finish; .*\n.*missing could not start: spawn .*missing ENOENT/);
});

test('a publish command that a signal kills keeps the marker, and the log names the signal', async () => {
  const config = {
    ...setup.config,
    records_dir: join(setup.dir, 'killed'),
    publish_command: ['/bin/sh', '-c', 'kill -9 $$', 'publish'],
  };
  const lines = [];
  await writeRecord(config, { ...EXAMPLE }, { log: (line) => lines.push(line) });
  assert.ok((await readdir(config.records_dir)).includes(`${EXAMPLE.job}.unpublished`));
  assert.deepEqual(lines, [
    `job ${EXAMPLE.job}: the publish command did not finish; the next poll runs it again:\n/bin/sh was killed by SIGKILL`,
  ]);
});

test('a marker without a record waits for the record', async () => {
  const config = { ...setup.config, records_dir: join(setup.dir, 'marker-only') };
  await mkdir(config.records_dir);
  await writeFile(join(config.records_dir, `${EXAMPLE.job}.unpublished`), '');
  await publishPending(config, { log: assert.fail });
  assert.deepEqual(await readdir(config.records_dir), [`${EXAMPLE.job}.unpublished`]);
});
