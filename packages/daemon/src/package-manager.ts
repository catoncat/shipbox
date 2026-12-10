import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type JsPackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

export function detectPackageManager(repoRoot: string): JsPackageManager {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { packageManager?: unknown };
      const pm = typeof parsed.packageManager === 'string' ? parsed.packageManager.trim().toLowerCase() : '';
      if (pm.startsWith('pnpm@') || pm === 'pnpm') return 'pnpm';
      if (pm.startsWith('yarn@') || pm === 'yarn') return 'yarn';
      if (pm.startsWith('npm@') || pm === 'npm') return 'npm';
      if (pm.startsWith('bun@') || pm === 'bun') return 'bun';
    } catch {}
  }
  if (existsSync(path.join(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(repoRoot, 'yarn.lock'))) return 'yarn';
  if (existsSync(path.join(repoRoot, 'package-lock.json'))) return 'npm';
  if (existsSync(path.join(repoRoot, 'bun.lock')) || existsSync(path.join(repoRoot, 'bun.lockb'))) return 'bun';
  return 'bun';
}

export function formatRunScriptCommand(pm: JsPackageManager, scriptName: string): string {
  return `${pm} run ${scriptName}`;
}
