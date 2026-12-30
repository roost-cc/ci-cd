// A helper of the node:test suites.
import { readFileSync } from 'node:fs';

/**
 * Whether the process `pid` runs and is not a zombie.
 * @param {number} pid
 */
export function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
}
