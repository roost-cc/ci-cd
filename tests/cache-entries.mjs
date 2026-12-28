// The entries of a result cache's results directory for one stage and tree,
// for tests/run.sh. Usage:
//
//   node tests/cache-entries.mjs <results dir> <stage> <tree> <command> [<code>]
//
// The commands:
//   count         prints the number of entries
//   drop          removes them, and prints 0
//   dir           prints the directory of each one
//   contradicted  prints each one as gate.json `contradicted` lists it
//   edit <code>   runs <code> on each `entry` (entry.json, parsed) and writes it back
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SHA256_HEX } from '../lib/schemas.mjs';

const [dir, stage, tree, command, code] = process.argv.slice(2);
const keys = existsSync(dir) ? readdirSync(dir).filter((name) => SHA256_HEX.test(name)) : [];
const found = [];
for (const key of keys) {
  const file = join(dir, key, 'entry.json');
  const entry = JSON.parse(readFileSync(file, 'utf8'));
  if (entry.stage === stage && entry.tree === tree) found.push({ key, file, entry });
}
if (command === 'count') console.log(found.length);
else if (command === 'drop') {
  for (const { key } of found) rmSync(join(dir, key), { recursive: true });
  console.log(0);
} else if (command === 'dir') {
  for (const { key } of found) console.log(join(dir, key));
} else if (command === 'contradicted') {
  for (const { key, entry } of found) {
    const unit = entry.unit ?? null;
    console.log(JSON.stringify({ stage, unit, key, environment: entry.environment, finished: entry.finished }));
  }
} else if (command === 'edit') {
  const change = new Function('entry', code);
  for (const { file, entry } of found) {
    change(entry);
    writeFileSync(file, JSON.stringify(entry));
  }
} else {
  console.error(`cache-entries: unknown command ${command}`);
  process.exit(2);
}
