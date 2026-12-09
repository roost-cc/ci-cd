// Preloaded with NODE_OPTIONS=--import for tests/run.sh: lib/stages.mjs gets
// this module as node:fs/promises, whose rename fails with EACCES when the
// target's file name is one of FAIL_RENAME (comma-separated).
import { rename as realRename } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';

export * from 'node:fs/promises';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/lib/stages.mjs')) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const failing = (process.env.FAIL_RENAME ?? '').split(',');

export async function rename(from, to) {
  if (failing.includes(basename(to))) {
    throw Object.assign(new Error(`EACCES: injected, rename '${from}' -> '${to}'`), { code: 'EACCES' });
  }
  return realRename(from, to);
}
