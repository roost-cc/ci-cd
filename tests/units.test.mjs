// The pool of lib/units.mjs that runs the units of a stage a few at a time.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, test } from 'node:test';

import { inPool } from '../lib/units.mjs';

describe('inPool', () => {
  test('runs every item, at most size at the same time', async () => {
    let running = 0;
    let most = 0;
    const done = [];
    await inPool([0, 1, 2, 3, 4], 2, async (item) => {
      most = Math.max(most, ++running);
      await sleep(5);
      running--;
      done.push(item);
    });
    assert.deepEqual(done.toSorted(), [0, 1, 2, 3, 4]);
    assert.equal(most, 2);
  });

  test('after an error, starts no item, waits for the items that run, and throws that error', async () => {
    const started = [];
    const ended = [];
    const pool = inPool([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      if (item === 0) {
        await sleep(10);
        throw new Error('item 0 failed');
      }
      await sleep(50);
      ended.push(item);
    });
    await assert.rejects(pool, { message: 'item 0 failed' });
    assert.deepEqual(started, [0, 1]);
    assert.deepEqual(ended, [1], 'the pool must wait for the item that runs');
  });

  test('throws the first error when two items fail', async () => {
    const pool = inPool([0, 1], 2, async (item) => {
      await sleep(item === 0 ? 30 : 5);
      throw new Error(`item ${item} failed`);
    });
    await assert.rejects(pool, { message: 'item 1 failed' });
  });
});
