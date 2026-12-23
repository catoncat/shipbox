import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PLACEHOLDER = '<!--__BAR_SCRIPT__-->';
const rootDir = import.meta.dir;
const entryPath = path.join(rootDir, 'src', 'index.ts');
const templatePath = path.join(rootDir, 'template.xml');
const outputPath = path.resolve(rootDir, '../../dashboards/shipbox-inbox.bar');

function normalizeDefaultExport(bundledJs: string): string {
  const exportMatch = /\nexport\s*\{\s*([A-Za-z_$][\w$]*)\s+as\s+default\s*\};?\s*$/.exec(bundledJs);
  if (!exportMatch) return bundledJs.trimEnd();
  const ident = exportMatch[1]!;
  const beforeExport = bundledJs.slice(0, exportMatch.index);
  const declRe = new RegExp(`\\n(?:var|const|let)\\s+${ident}\\s*=\\s*\\{`);
  const declMatch = declRe.exec(beforeExport);
  if (declMatch) {
    const start = declMatch.index;
    const replaced = beforeExport.slice(0, start) + '\nexport default {' + beforeExport.slice(start + declMatch[0].length);
    return replaced.trimEnd();
  }
  return `${beforeExport.trimEnd()}\nexport default ${ident};`;
}

export async function buildBarDashboardSource(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'esm',
    minify: false,
    sourcemap: 'none',
  });

  if (!result.success) {
    const details = result.logs.map(log => String(log)).join('\n');
    throw new Error(`Failed to bundle @shipbox/metrix-bar:\n${details}`);
  }

  const output = result.outputs[0];
  if (!output) {
    throw new Error('Bun.build produced no output for @shipbox/metrix-bar');
  }

  const rawJs = await output.text();
  const script = normalizeDefaultExport(rawJs);

  if (script.includes(']]>')) {
    throw new Error('Bundled dashboard script contains "]]>", which breaks XML CDATA');
  }

  new Bun.Transpiler({ loader: 'js' }).transformSync(script);

  const template = readFileSync(templatePath, 'utf8');
  if (!template.includes(PLACEHOLDER)) {
    throw new Error(`Missing placeholder "${PLACEHOLDER}" in ${templatePath}`);
  }

  return template.replace(PLACEHOLDER, () => script);
}

if (import.meta.main) {
  const xml = await buildBarDashboardSource();
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, xml, 'utf8');
  const bytes = statSync(outputPath).size;
  const kb = (bytes / 1024).toFixed(2);
  console.log(`Built dashboards/shipbox-inbox.bar: ${kb} kB (${bytes} bytes)`);
}
