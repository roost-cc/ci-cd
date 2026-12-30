// The JSON Schemas of the version 2 gate contract and of the queue's config,
// requests and records, checked with ajv. ci-cd's npm dependencies (package.json) load only on version
// 2 and queue code paths, through importDependency, so a version 1 repo needs no
// node_modules in the ci-cd checkout.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fail } from './runner-error.mjs';

const CI_CD_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SCHEMA_DIR = join(CI_CD_DIR, 'schema');
// Read without ajv: the stage lists below come from it on every code path.
const CONFIG_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd.schema.json'), 'utf8'));
const STAGES_SCHEMA = CONFIG_SCHEMA.$defs.stages;

// The gate's eight stages, in the order they run: `$defs/stages` `required`.
export const STAGES = STAGES_SCHEMA.required;
// `.ci-cd.json` `promotion`: how a commit reaches main.
export const PROMOTIONS = CONFIG_SCHEMA.$defs['config-keys'].properties.promotion.enum;
// The stages whose settings are `$defs/test-stage`: they write the JUnit and coverage reports.
export const TEST_STAGES = new Set(
  STAGES.filter((name) => STAGES_SCHEMA.properties[name].else.$ref === '#/$defs/test-stage'),
);
const QUEUE_RECORD_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd-queue-record.schema.json'), 'utf8'));
// A queue job ID: the record schema's `$defs/job-id`. The ID names the record file.
export const JOB_ID = new RegExp(QUEUE_RECORD_SCHEMA.$defs['job-id'].pattern);
const GATE_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd-gate.schema.json'), 'utf8'));
// A commit ID: the gate schema's `$defs/sha`.
export const COMMIT_ID = new RegExp(GATE_SCHEMA.$defs.sha.pattern);
// A SHA-256 as hex, the shape of a cache key: the gate schema's `$defs/sha256`.
export const SHA256_HEX = new RegExp(GATE_SCHEMA.$defs.sha256.pattern);
const DEPLOYMENT_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd-deployment.schema.json'), 'utf8'));
// The deployment config's `cache` and `recorder` blocks. The gate reads that
// config with no npm dependency, so its loader checks them by these rules without ajv.
export const DEPLOYMENT_CACHE_SCHEMA = DEPLOYMENT_SCHEMA.properties.cache;
export const DEPLOYMENT_RECORDER_SCHEMA = DEPLOYMENT_SCHEMA.properties.recorder;
const CACHE_ENTRY_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd-cache.schema.json'), 'utf8'));
// The `schema` value of a result cache entry's entry.json.
export const CACHE_SCHEMA = CACHE_ENTRY_SCHEMA.properties.schema.const;
const INPUTS_FILE_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd-inputs.schema.json'), 'utf8'));
// The `schema` value of a unit's inputs file, and of a list of inputs in the result cache.
export const INPUTS_SCHEMA = INPUTS_FILE_SCHEMA.properties.schema.const;
const RUN_RECORD_SCHEMA = JSON.parse(readFileSync(join(SCHEMA_DIR, 'ci-cd-run.schema.json'), 'utf8'));
// The `schema` value of a run record, one line of the run log.
export const RUN_SCHEMA = RUN_RECORD_SCHEMA.properties.schema.const;

/**
 * Imports one of ci-cd's npm dependencies. When it is not installed, fails
 * with the one command that installs it.
 * @param {string} specifier
 */
export async function importDependency(specifier) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return fail(`v2 needs its npm dependencies: npm ci --prefix ${CI_CD_DIR}`);
  }
}

let schemas;

// The compiled schemas, compiled once per process.
function loadSchemas() {
  schemas ??= compileSchemas();
  return schemas;
}

async function compileSchemas() {
  const { default: Ajv2020 } = await importDependency('ajv/dist/2020.js');
  // allowUnionTypes: an action's env values are a string, a number or a boolean.
  // strictRequired off: a `required` names properties that a `$ref`'d schema
  // defines, and ajv's check does not follow `$ref`.
  const ajv = new Ajv2020({
    strict: true,
    allowUnionTypes: true,
    strictRequired: false,
    allErrors: true,
    verbose: true,
  });
  ajv.addSchema(CONFIG_SCHEMA);
  // The request and the record schemas refer to each other (the kinds, the
  // job ID), so both are added before either is compiled.
  const queueRequest = await readSchema('ci-cd-queue-request.schema.json');
  ajv.addSchema(queueRequest);
  ajv.addSchema(QUEUE_RECORD_SCHEMA);
  return {
    configV2: ajv.compile({ $ref: `${CONFIG_SCHEMA.$id}#/$defs/config-v2` }),
    quarantine: ajv.compile(await readSchema('ci-cd-quarantine.schema.json')),
    gate: ajv.compile(await readSchema('ci-cd-gate.schema.json')),
    // After the gate schema: an entry's fields have the shapes of gate.json's.
    cacheEntry: ajv.compile(CACHE_ENTRY_SCHEMA),
    inputs: ajv.compile(INPUTS_FILE_SCHEMA),
    // After the gate schema: a record's fields have the shapes of gate.json's.
    runRecord: ajv.compile(RUN_RECORD_SCHEMA),
    queue: ajv.compile(await readSchema('ci-cd-queue.schema.json')),
    // After the gate and queue schemas: a record holds each repo's gate.json and
    // the config's job image.
    queueRequest: ajv.getSchema(queueRequest.$id),
    queueRecord: ajv.getSchema(QUEUE_RECORD_SCHEMA.$id),
  };
}

async function readSchema(name) {
  return JSON.parse(await readFile(join(SCHEMA_DIR, name), 'utf8'));
}

/**
 * The errors of a version 2 .ci-cd.json, one line each; none when it is valid.
 * @param {unknown} config
 * @returns {Promise<string[]>}
 */
export async function validateV2(config) {
  const errors = errorLines((await loadSchemas()).configV2, config);
  return errors.length > 0 ? errors : [...sharedReportErrors(config), ...v8CoverageErrors(config)];
}

// A path of a config, with its repeated and trailing slashes made one, and its
// `.` and `..` segments taken out where they can be.
const cleanPath = (path) => posix.normalize(path).replace(/\/$/, '');

// Each report of a test stage is a file of its own, so `reports.junit` and
// `reports.coverage` must not name the same path. The schema cannot compare
// two values.
function sharedReportErrors(config) {
  const errors = [];
  for (const [name, stage] of Object.entries(config.stages)) {
    if (!stage.reports) continue;
    const junit = [stage.reports.junit].flat().map(cleanPath);
    const shared = [stage.reports.coverage].flat().filter((path) => junit.includes(cleanPath(path)));
    if (shared.length > 0) {
      errors.push(`stages.${name}.reports: junit and coverage must not name the same file: ${shared.join(', ')}`);
    }
  }
  return errors;
}

// The run removes a unit's V8 coverage directory after it has read it, so that
// directory must not be one of the unit's reports or hold one. The schema
// cannot compare two values; it already refuses a `.` or `..` segment in a
// unit's paths. A symbolic link
// is checked when the run reads the directory (lib/units.mjs readUnitInputs).
function v8CoverageErrors(config) {
  const errors = [];
  for (const [name, stage] of Object.entries(config.stages)) {
    const coverage = stage.units?.inputs.v8_coverage;
    if (coverage === undefined) continue;
    const dir = cleanPath(coverage);
    for (const [report, value] of Object.entries(stage.reports)) {
      const path = cleanPath(value);
      if (path === dir || path.startsWith(`${dir}/`)) {
        errors.push(
          `stages.${name}.units.inputs.v8_coverage: must not be or hold reports.${report}, ` +
            'because the run removes the directory after it has read it',
        );
      }
    }
  }
  return errors;
}

/**
 * The errors of a quarantine list, one line each; none when it is valid.
 * @param {unknown} list
 * @returns {Promise<string[]>}
 */
export async function validateQuarantine(list) {
  return errorLines((await loadSchemas()).quarantine, list);
}

/**
 * The errors of a gate result (gate.json), one line each; none when it is valid.
 * @param {unknown} result
 * @returns {Promise<string[]>}
 */
export async function validateGate(result) {
  return errorLines((await loadSchemas()).gate, result);
}

/**
 * The errors of a result cache entry (entry.json), one line each; none when it is valid.
 * @param {unknown} entry
 * @returns {Promise<string[]>}
 */
export async function validateCacheEntry(entry) {
  return errorLines((await loadSchemas()).cacheEntry, entry);
}

/**
 * The errors of a unit's inputs file (ci-cd-inputs/v1), one line each; none when it is valid.
 * @param {unknown} inputs
 * @returns {Promise<string[]>}
 */
export async function validateInputs(inputs) {
  return errorLines((await loadSchemas()).inputs, inputs);
}

/**
 * The files of `text`, the text of a unit's inputs file or of a list of inputs
 * in the result cache (ci-cd-inputs/v1), or the problem that makes it no valid
 * inputs file.
 * @param {string} text
 * @returns {Promise<{ files: string[] } | { problem: string }>}
 */
export async function parseInputs(text) {
  let inputs;
  try {
    inputs = JSON.parse(text);
  } catch (error) {
    return { problem: `its inputs file is not JSON: ${error.message}` };
  }
  const errors = await validateInputs(inputs);
  if (errors.length > 0) return { problem: `its inputs file is not valid: ${errors.join('; ')}` };
  return { files: inputs.files };
}

/**
 * The errors of a run record (one line of the run log), one line each; none when it is valid.
 * @param {unknown} record
 * @returns {Promise<string[]>}
 */
export async function validateRunRecord(record) {
  return errorLines((await loadSchemas()).runRecord, record);
}

/**
 * The errors of a queue config (bin/ci queue serve), one line each; none when it is valid.
 * @param {unknown} config
 * @returns {Promise<string[]>}
 */
export async function validateQueueConfig(config) {
  return errorLines((await loadSchemas()).queue, config);
}

/**
 * The errors of a queue request (a refs/queue/<job-id> tag's message), one line each; none when it is valid.
 * @param {unknown} request
 * @returns {Promise<string[]>}
 */
export async function validateQueueRequest(request) {
  return errorLines((await loadSchemas()).queueRequest, request);
}

/**
 * The errors of a queue record, one line each; none when it is valid.
 * @param {unknown} record
 * @returns {Promise<string[]>}
 */
export async function validateQueueRecord(record) {
  return errorLines((await loadSchemas()).queueRecord, record);
}

function errorLines(validate, data) {
  if (validate(data)) return [];
  // An `if` error only repeats the errors of its `then` or `else`, and a
  // `propertyNames` error the errors of its schema.
  const lines = validate.errors
    .filter((error) => error.keyword !== 'if' && error.keyword !== 'propertyNames')
    .map(errorLine);
  return [...new Set(lines)];
}

// One ajv error as `<path>: <what is wrong>`. The path names the property at
// fault: for a missing or an extra property, that property. In the schemas, the
// `description` of a schema that holds `required`, `additionalProperties: false`,
// `unevaluatedProperties: false` or `not` is the reason for that rule, and the
// line ends with it; `title`
// holds any other text.
function errorLine(error) {
  const { keyword, params, parentSchema } = error;
  const segments = error.instancePath.split('/').slice(1).map(unescapePointer);
  const why = parentSchema?.description;
  // An error of a `propertyNames` schema is about a key of the object, not its value.
  const path = pathOf(segments) + (error.propertyName === undefined ? '' : `[${JSON.stringify(error.propertyName)}]`);
  if (keyword === 'required') {
    return `${pathOf([...segments, params.missingProperty])}: is required${why ? `: ${why}` : ''}`;
  }
  if (keyword === 'additionalProperties' || keyword === 'unevaluatedProperties') {
    const property = params.additionalProperty ?? params.unevaluatedProperty;
    return `${pathOf([...segments, property])}: is not allowed here${why ? `: ${why}` : ''}`;
  }
  if (keyword === 'not') return `${path}: ${why || 'is not allowed here'}`;
  if (keyword === 'enum') return `${path}: must be one of ${params.allowedValues.join(', ')}`;
  return `${path}: ${error.message}`;
}

function unescapePointer(segment) {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function pathOf(segments) {
  if (segments.length === 0) return '(root)';
  return segments
    .map((segment, index) => (/^\d+$/.test(segment) ? `[${segment}]` : index ? `.${segment}` : segment))
    .join('');
}
