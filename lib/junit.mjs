// The JUnit reports of the version 2 test stages and the quarantine list:
// test IDs, the testcases that failed, and the quarantine rule (README
// "Contract v2", "Retry and quarantine"). fast-xml-parser loads only when a
// test stage fails, through importDependency.
import { readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import { fail } from './runner-error.mjs';
import { importDependency, validateQuarantine } from './schemas.mjs';

let parser;

// One parser per process. Attributes keep their `@_` prefix, so a testcase's
// `failure` attribute (node --test writes one) never hides its `failure` child.
// htmlEntities decodes numeric character references such as `&#39;` (Go's XML
// encoder writes quotes so) and `&#10;` (node --test), besides XML's own five.
async function loadParser() {
  if (!parser) {
    const { XMLParser, XMLValidator } = await importDependency('fast-xml-parser');
    const xml = new XMLParser({
      ignoreAttributes: false,
      htmlEntities: true,
      isArray: (name) => name === 'testcase' || name === 'testsuite',
    });
    parser = { xml, validate: (text) => XMLValidator.validate(text) };
  }
  return parser;
}

/**
 * Every testcase of the JUnit report at `path`, at any depth of a `testsuites`
 * or a lone `testsuite` root, as `{ id, status }`. The ID is `<where>::<name>`:
 * `<where>` is the `file` attribute made relative to `root` when the testcase
 * has one, else its `classname`. A relative `file` is taken from `dir`, where
 * the stage ran. Both directories are resolved to their real paths first, as
 * a test runner writes them, so a symlink on the way gives no `../` ID.
 * `status` is `failed` when the testcase made its runner exit non-zero
 * (failedTestcase), else `skipped` for a `skipped` child, else `passed`.
 * @param {string} path
 * @param {{ root: string, dir: string }} dirs `root`, the directory of .ci-cd.json, and `dir`, the stage's working directory
 * @returns {Promise<{ id: string, status: 'passed' | 'failed' | 'skipped' }[]>}
 */
export async function readJunit(path, { root, dir }) {
  const { xml, validate } = await loadParser();
  const text = await readFile(path, 'utf8');
  const valid = validate(text);
  if (valid !== true) fail(`${path} is not valid XML: ${valid.err.msg} (line ${valid.err.line})`);
  const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)]);
  return collectTestcases(xml.parse(text)).map((testcase) => ({
    id: `${where(testcase, realRoot, realDir)}::${testcase['@_name'] ?? ''}`,
    status: failedTestcase(testcase) ? 'failed' : 'skipped' in testcase ? 'skipped' : 'passed',
  }));
}

// Whether a testcase made its runner exit non-zero. An `error` child always
// does (pytest: a skipped test whose fixture teardown raises). A `failure`
// child does without a `skipped` child. Beside a `skipped` child, only a
// `hookFailed` failure of a test that is not `todo` does: `node --test` exits 0
// for a failing todo test, and for a test that calls `t.skip()` and then throws.
function failedTestcase(testcase) {
  if ('error' in testcase) return true;
  if (!('failure' in testcase)) return false;
  if (!('skipped' in testcase)) return true;
  const types = (tag) => [testcase[tag]].flat().map((child) => child?.['@_type']);
  return types('failure').includes('hookFailed') && !types('skipped').includes('todo');
}

// An empty `<testcase/>` parses as '', not as an object: it becomes {}.
function collectTestcases(node) {
  if (Array.isArray(node)) return node.flatMap(collectTestcases);
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'testcase'
      ? value.map((testcase) => (typeof testcase === 'object' ? testcase : {}))
      : collectTestcases(value),
  );
}

function where(testcase, root, dir) {
  const file = testcase['@_file'];
  if (file) return relative(root, resolve(dir, file));
  return testcase['@_classname'] ?? '';
}

/**
 * The quarantine list at `path` (relative to `root`), checked against
 * schema/ci-cd-quarantine.schema.json, as a map of test ID to bug. Fails when
 * the file cannot be read or does not match the schema.
 * @param {string} root the directory of .ci-cd.json
 * @param {string} path `.ci-cd.json` `quarantine`
 * @returns {Promise<Map<string, string>>}
 */
export async function readQuarantine(root, path) {
  const file = resolve(root, path);
  let list;
  try {
    list = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    fail(`cannot read the quarantine list ${path}: ${error.message}`);
  }
  const errors = await validateQuarantine(list);
  if (errors.length > 0) fail(`the quarantine list ${path} is invalid:\n- ${errors.join('\n- ')}`);
  return new Map(list.tests.map((test) => [test.id, test.bug]));
}
