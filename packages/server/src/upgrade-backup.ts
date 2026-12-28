import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const KEPT = 5;

/** Copy the database before another version opens it for the first time. Uploaded files never change, so they need no copy. */
export function backUpBeforeUpgrade(dataDir: string, version: string): string | null {
  const file = path.join(dataDir, 'inbox.db');
  const marker = path.join(dataDir, 'version');
  const previous = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : 'unknown';
  if (previous === version) return null;
  let copy: string | null = null;
  if (existsSync(file)) {
    const dir = path.join(dataDir, 'backups');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copy = path.join(dir, `inbox-${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${previous}.db`);
    const db = new Database(file);
    try { db.run('VACUUM INTO ?', [copy]); } finally { db.close(); }
    for (const old of readdirSync(dir).filter(name => name.startsWith('inbox-')).sort().slice(0, -KEPT)) rmSync(path.join(dir, old));
  } else mkdirSync(dataDir, { recursive: true });
  writeFileSync(marker, `${version}\n`);
  return copy;
}
