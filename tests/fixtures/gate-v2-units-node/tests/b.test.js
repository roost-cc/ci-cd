import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { b } from '../lib/b.js';

test('b', () => {
  assert.equal(b(), 'b');
  const child = fileURLToPath(new URL('../lib/child.js', import.meta.url));
  assert.equal(execFileSync(process.execPath, [child], { encoding: 'utf8' }), 'child\n');
});
