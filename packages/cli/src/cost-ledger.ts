import { copyFileSync, existsSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

export function readCostLedger<T>(path: string, read: (db: Database) => T): T {
  const online = () => existsSync(`${path}-shm`) && existsSync(`${path}-wal`);
  // A read-only connection may not be able to rebuild a missing WAL index.
  // Recover on a private copy, including commits not yet in the main file.
  using dir = online() ? null : mkdtempDisposableSync(join(tmpdir(), 'shipbox-ledger-'));
  let source = path;
  if (dir) {
    const copy = join(dir.path, 'ledger.db');
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    if (!online()) source = copy;
  }
  using db = new Database(source, { readonly: source === path });
  db.exec('PRAGMA query_only = ON; BEGIN');
  return read(db);
}
