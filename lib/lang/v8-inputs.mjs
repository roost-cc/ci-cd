// A unit's inputs from Node's V8 coverage: the directory that NODE_V8_COVERAGE
// names holds one JSON file for each process that ran, and each file's
// `result[].url` names a script that the process loaded. Node documents the
// format at https://nodejs.org/api/cli.html#node_v8_coveragedir.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The paths of the scripts that the processes of a unit loaded, from the V8
 * coverage files in `dir`, or the problem that makes them no valid inputs.
 * Only a `file:` URL names a file; a URL such as `node:fs` does not.
 * @param {string} dir
 * @returns {Promise<{ files: string[] } | { problem: string }>}
 */
export async function readV8Inputs(dir) {
  let names;
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    if (error.code !== 'ENOENT') return { problem: error.message };
    names = [];
  }
  if (names.length === 0) return { problem: 'it wrote no V8 coverage' };
  const files = [];
  for (const name of names.sort()) {
    try {
      const { result } = JSON.parse(await readFile(join(dir, name), 'utf8'));
      // A string is iterable too, and gives no script: only a list is a result.
      if (!Array.isArray(result)) throw new Error('its result is not a list');
      for (const { url } of result) {
        if (url.startsWith('file:')) files.push(fileURLToPath(url));
      }
    } catch (error) {
      return { problem: `its V8 coverage file ${name} is not valid: ${error.message}` };
    }
  }
  return { files };
}
