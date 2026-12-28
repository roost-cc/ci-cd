import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { b } from '../lib/b.js';

test('b', () => {
  assert.equal(b(), 'b');
  const child = new URL('../lib/child.js', import.meta.url).pathname;
  assert.equal(execFileSync(process.execPath, [child], { encoding: 'utf8' }), 'child\n');
});
