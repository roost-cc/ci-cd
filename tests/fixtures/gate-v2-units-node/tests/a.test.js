import assert from 'node:assert/strict';
import test from 'node:test';

// A package under node_modules, which git ignores: tests/run.sh installs it.
import dep from 'dep';

import { a } from '../lib/a.js';

test('a', () => {
  assert.equal(a(), 'a');
  assert.equal(dep, 'dep');
});
