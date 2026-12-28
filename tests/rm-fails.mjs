// Loaded with NODE_OPTIONS=--import=<this file>: fs/promises rm removes the
// path, and then throws EIO when the path ends with $RM_FAILS_SUFFIX. It
// stands in for a file system that fails a removal, which a test cannot make
// for a directory that the run itself makes and removes.
import { syncBuiltinESMExports } from 'node:module';
import promises from 'node:fs/promises';

const suffix = process.env.RM_FAILS_SUFFIX;
if (suffix) {
  const rm = promises.rm;
  promises.rm = async (path, options) => {
    await rm(path, options);
    if (!String(path).endsWith(suffix)) return;
    const error = new Error(`EIO: i/o error, rm '${path}'`);
    error.code = 'EIO';
    throw error;
  };
  syncBuiltinESMExports();
}
