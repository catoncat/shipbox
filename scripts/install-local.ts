#!/usr/bin/env bun
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

interface ShimSpec {
  readonly name: string;
  readonly entryRelPath: string;
}

const SHIMS: readonly ShimSpec[] = [
  { name: 'shipbox', entryRelPath: 'packages/cli/src/main.ts' },
  { name: 'dev-cost', entryRelPath: 'packages/cli/src/dev-cost-bin.ts' },
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function installLocalShims(binDir: string, repoRoot: string): string[] {
  const resolvedBinDir = path.resolve(binDir);
  mkdirSync(resolvedBinDir, { recursive: true });

  const installed: string[] = [];
  for (const shim of SHIMS) {
    const entryAbs = path.resolve(repoRoot, shim.entryRelPath);
    const targetPath = path.join(resolvedBinDir, shim.name);
    const tmpPath = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`;
    const script = `#!/usr/bin/env sh\nexec bun ${shellQuote(entryAbs)} "$@"\n`;

    writeFileSync(tmpPath, script, { encoding: 'utf8', mode: 0o755 });
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, targetPath);
    chmodSync(targetPath, 0o755);
    installed.push(targetPath);
  }
  return installed;
}

if (import.meta.main) {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    strict: true,
    options: {
      'bin-dir': { type: 'string' },
    },
  });

  const home = process.env.HOME?.trim() || os.homedir();
  const binDir = parsed.values['bin-dir']?.trim() || path.join(home, '.local', 'bin');
  const repoRoot = path.resolve(import.meta.dir, '..');
  const paths = installLocalShims(binDir, repoRoot);

  for (const p of paths) {
    process.stdout.write(`Installed ${p}\n`);
  }
}
