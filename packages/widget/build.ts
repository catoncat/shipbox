import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const rootDir = import.meta.dir;
const distDir = join(rootDir, 'dist');
mkdirSync(distDir, { recursive: true });

interface BuildTarget {
  readonly entry: string;
  readonly outfile: string;
  readonly format: 'iife' | 'esm';
}

const targets: readonly BuildTarget[] = [
  {
    entry: join(rootDir, 'src', 'auto-script.ts'),
    outfile: 'widget.iife.js',
    format: 'iife',
  },
  {
    entry: join(rootDir, 'src', 'index.ts'),
    outfile: 'index.js',
    format: 'esm',
  },
];

for (const target of targets) {
  const result = await Bun.build({
    entrypoints: [target.entry],
    outdir: distDir,
    naming: target.outfile,
    target: 'browser',
    format: target.format,
    minify: true,
    sourcemap: 'none',
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  const outPath = join(distDir, target.outfile);
  const bytes = statSync(outPath).size;
  const kb = (bytes / 1024).toFixed(2);
  console.log(`Built ${target.outfile}: ${kb} kB (${bytes} bytes)`);
}
