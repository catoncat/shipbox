import { parseArgs } from 'node:util';
import path from 'node:path';

const { values } = parseArgs({ options: {
  repo: { type: 'string', default: path.resolve(import.meta.dir, '../../..') },
  runs: { type: 'string', default: '250' }, seed: { type: 'string', default: '20261219' },
  only: { type: 'string' }, list: { type: 'boolean' },
} });
const runs = Number(values.runs), seed = Number(values.seed);
if (!Number.isSafeInteger(runs) || runs <= 0 || !Number.isInteger(seed)) throw new Error('Use --runs <positive integer> and --seed <integer>');
const { stateSuites }: typeof import('../../../packages/daemon/test/properties') =
  await import(path.resolve(values.repo, 'packages/daemon/test/properties/index.ts'));
const suites = stateSuites({ runs, seed });
if (values.list) {
  console.log(suites.map(s => s.name).join('\n'));
  process.exit(0);
}
const selected = new Set(values.only?.split(',').map(s => s.trim()) ?? suites.map(s => s.name));
for (const name of selected) {
  if (!suites.some(s => s.name === name)) throw new Error(`Unknown suite '${name}'. Run bun run verify:state --list`);
}
console.log(`Daemon properties · seed ${seed}, runs ${runs}`);
for (const { name, run } of suites) {
  if (!selected.has(name)) continue;
  try {
    await run();
    console.log(`[PASS] ${name}`);
  } catch (error) {
    console.error(`[FAIL] ${name} · replay with bun run verify:state --only ${name} --seed ${seed} --runs ${runs}`, error);
    process.exitCode = 1;
  }
}
