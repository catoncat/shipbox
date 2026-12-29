import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BoundaryValidationError } from '../../core/src/validation';

const KEPT = 7;
const DAY_MS = 86_400_000;
/** A restored inbox must not reuse the event numbers its daemon has already seen, or the daemon skips new feedback. */
const EVENT_GAP = 1_000_000;
const NAME = /^inbox-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-(.+?)(?:\.db)?$/;

export interface InboxBackup {
  readonly name: string;
  readonly at: string;
}

const hasTable = (db: Database, name: string) => db.query('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== null;

/** Paths of all uploads the database knows, relative to the data directory. */
export function uploadPaths(db: Database): string[] {
  const shots = db.query<{ file: string }, []>("SELECT 'shots/' || id || '.' || screenshot_ext AS file FROM feedback WHERE screenshot_ext IS NOT NULL").all();
  const assets = hasTable(db, 'assets') ? db.query<{ file: string }, []>("SELECT 'assets/' || id || '.' || ext AS file FROM assets").all() : [];
  return [...shots, ...assets].map(row => row.file);
}

const lastEvent = (db: Database) => hasTable(db, 'events')
  ? db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get()?.seq ?? 0 : 0;

/** Uploads never change, so a hard link is enough. On another disk, the previous backup can still share its copy. */
function share(to: string, sources: readonly string[]) {
  const present = sources.filter(source => existsSync(source));
  for (const source of present) {
    try { return linkSync(source, to); } catch { /* another disk, or no support for links */ }
  }
  if (present[0]) copyFileSync(present[0], to);
}

/** Each backup is a complete data directory. Before 0.8 it was only the database. */
export class InboxBackups {
  error: string | null = null;

  constructor(private readonly dataDir: string, readonly dir = path.join(dataDir, 'backups')) {}

  /** Newest first. */
  list(): InboxBackup[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).sort().reverse().flatMap(name => {
      const [, hour, minute, second, ms] = NAME.exec(name) ?? [];
      return hour ? [{ name, at: `${hour}:${minute}:${second}.${ms}Z` }] : [];
    });
  }

  create(label: string): InboxBackup {
    const [previous] = this.list();
    const at = new Date().toISOString();
    const name = `inbox-${at.replaceAll(/[:.]/g, '-')}-${label}`;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const left of readdirSync(this.dir).filter(entry => entry.startsWith('.inbox-'))) rmSync(path.join(this.dir, left), { recursive: true });
    const partial = path.join(this.dir, `.${name}`);
    for (const folder of ['assets', 'shots']) mkdirSync(path.join(partial, folder), { recursive: true, mode: 0o700 });
    const copy = path.join(partial, 'inbox.db');
    try {
      const live = new Database(path.join(this.dataDir, 'inbox.db'));
      try { live.run('PRAGMA busy_timeout = 5000'); live.run('VACUUM INTO ?', [copy]); } finally { live.close(); }
      const db = new Database(copy);
      try {
        if (lastEvent(db)) db.run("UPDATE sqlite_sequence SET seq = seq + ? WHERE name = 'events'", [EVENT_GAP]);
        for (const file of uploadPaths(db)) {
          share(path.join(partial, file), [path.join(this.dataDir, file), ...(previous ? [path.join(this.dir, previous.name, file)] : [])]);
        }
      } finally { db.close(); }
      renameSync(partial, path.join(this.dir, name));
    } catch (error) {
      rmSync(partial, { recursive: true, force: true });
      throw error;
    }
    return { name, at };
  }

  prune() {
    for (const { name } of this.list().slice(KEPT)) rmSync(path.join(this.dir, name), { recursive: true, force: true });
  }

  /** Once a day. A failure is kept for the owner to see, and tried again. */
  createIfDue(label: string) {
    const [last] = this.list();
    if (last && Date.now() - Date.parse(last.at) < DAY_MS) return;
    try {
      this.create(label);
      this.prune();
      this.error = null;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      console.error(`[shipbox-inbox] backup failed: ${this.error}`);
    }
  }

  /** Puts a backup in place of the current data, which is backed up first. No inbox may have the data open. */
  restore(name: string): InboxBackup {
    this.assertExists(name);
    const saved = this.create('before-restore');
    const current = new Database(path.join(this.dataDir, 'inbox.db'));
    const seen = lastEvent(current);
    current.close();

    const source = path.join(this.dir, name);
    const next = path.join(this.dataDir, 'inbox.db.restoring');
    copyFileSync(this.databaseOf(name), next);
    const db = new Database(next);
    let files: string[];
    try {
      db.run("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'events'", [seen + 1]);
      // Or old feedback that was just brought back would be deleted again within minutes.
      if (hasTable(db, 'settings')) db.run("DELETE FROM settings WHERE key = 'keep_days'");
      files = uploadPaths(db);
    } finally { db.close(); }
    // The database goes last, so an interruption leaves either the old state or the new one.
    for (const file of files) {
      const to = path.join(this.dataDir, file);
      mkdirSync(path.dirname(to), { recursive: true });
      if (!existsSync(to)) share(to, [path.join(source, file)]);
    }
    for (const suffix of ['-wal', '-shm']) rmSync(path.join(this.dataDir, `inbox.db${suffix}`), { force: true });
    renameSync(next, path.join(this.dataDir, 'inbox.db'));
    const known = new Set(files);
    for (const folder of ['assets', 'shots']) {
      for (const file of existsSync(path.join(this.dataDir, folder)) ? readdirSync(path.join(this.dataDir, folder)) : []) {
        if (!known.has(`${folder}/${file}`)) rmSync(path.join(this.dataDir, folder, file));
      }
    }
    return saved;
  }

  assertExists(name: string) {
    if (!this.list().some(backup => backup.name === name)) throw new BoundaryValidationError('backup_not_found', `Backup '${name}' not found`, 404);
  }

  /** Changes the data inside every backup. */
  edit(change: (db: Database, dir: string) => void) {
    for (const { name } of this.list()) {
      const db = new Database(this.databaseOf(name));
      try {
        db.run('PRAGMA foreign_keys = ON');
        change(db, path.join(this.dir, name));
      } finally { db.close(); }
    }
  }

  private databaseOf(name: string) {
    const entry = path.join(this.dir, name);
    return statSync(entry).isDirectory() ? path.join(entry, 'inbox.db') : entry;
  }
}

/** Back up before another version opens the database for the first time. */
export function backUpBeforeUpgrade(dataDir: string, version: string, backups: InboxBackups): string | null {
  const marker = path.join(dataDir, 'version');
  const previous = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : 'unknown';
  if (previous === version) return null;
  let copy: string | null = null;
  if (existsSync(path.join(dataDir, 'inbox.db'))) {
    copy = path.join(backups.dir, backups.create(previous).name);
    backups.prune();
  } else mkdirSync(dataDir, { recursive: true });
  writeFileSync(marker, `${version}\n`);
  return copy;
}
