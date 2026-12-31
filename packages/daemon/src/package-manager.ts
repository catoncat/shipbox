import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const CUSTOMER_ADOPT = 'bun run customer:adopt';

type JsPackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

export function projectScripts(root: string) {
  let pkg: { packageManager?: string; scripts?: Record<string, unknown> } = {};
  try { pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) ?? {}; }
  catch { /* Repositories without package.json use a policy command or Git. */ }

  const declared = /^(bun|pnpm|yarn|npm)(?:@|$)/i.exec(String(pkg.packageManager).trim());
  const has = (file: string) => existsSync(path.join(root, file));
  const manager = declared?.[1].toLowerCase() as JsPackageManager | undefined
    ?? (has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('package-lock.json') ? 'npm' : 'bun');
  const script = (name: string) => {
    const value = pkg.scripts?.[name];
    return typeof value === 'string' ? value.trim() : '';
  };
  return { manager, script };
}
