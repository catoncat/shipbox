import type { Database } from 'bun:sqlite';
import type { ErrorFamily } from './error-families';
import type { ErrorMuteMode, MutedErrorItem, StoredDeskIncident } from './error-desk-types';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface ErrorDeskSnapshot {
  readonly appId: string;
  readonly triggerSignature: string;
  readonly incidents: readonly StoredDeskIncident[];
  readonly model: string | null;
  readonly costCny: number | null;
  readonly generatedAt: string;
  readonly error: string | null;
  readonly errorAt: string | null;
}

interface SnapshotRow {
  app_id: string;
  trigger_signature: string;
  incidents_json: string;
  model: string | null;
  cost_cny: number | null;
  generated_at: string;
  error: string | null;
  error_at: string | null;
}

interface MuteRow {
  family_id: string;
  app_id: string;
  fingerprint: string;
  title: string;
  mode: string;
  muted_release: string | null;
  expires_at: string | null;
  muted_at: string;
}

function parseMuteMode(raw: string): ErrorMuteMode {
  return raw === 'release' || raw === 'forever' ? raw : '7d';
}

function rowToMute(row: MuteRow): MutedErrorItem {
  return {
    familyId: row.family_id,
    appId: row.app_id,
    fingerprint: row.fingerprint,
    title: row.title,
    mode: parseMuteMode(row.mode),
    mutedRelease: row.muted_release,
    expiresAt: row.expires_at,
    mutedAt: row.muted_at,
  };
}

function rowToSnapshot(row: SnapshotRow): ErrorDeskSnapshot {
  let incidents: StoredDeskIncident[] = [];
  try {
    const parsed: unknown = JSON.parse(row.incidents_json);
    if (Array.isArray(parsed)) incidents = parsed as StoredDeskIncident[];
  } catch { /* fallback to empty */ }
  return {
    appId: row.app_id,
    triggerSignature: row.trigger_signature,
    incidents,
    model: row.model,
    costCny: row.cost_cny,
    generatedAt: row.generated_at,
    error: row.error,
    errorAt: row.error_at,
  };
}

export class ErrorDeskStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS error_mutes (
        family_id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        muted_release TEXT,
        expires_at TEXT,
        muted_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_error_mutes_app ON error_mutes (app_id, muted_at DESC);

      CREATE TABLE IF NOT EXISTS error_desk_snapshots (
        app_id TEXT PRIMARY KEY,
        trigger_signature TEXT NOT NULL,
        incidents_json TEXT NOT NULL DEFAULT '[]',
        model TEXT,
        cost_cny REAL,
        generated_at TEXT NOT NULL,
        error TEXT,
        error_at TEXT
      );

      CREATE TABLE IF NOT EXISTS error_desk_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL,
        model TEXT,
        cost_cny REAL,
        family_count INTEGER NOT NULL DEFAULT 0,
        incident_count INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_error_desk_runs_created ON error_desk_runs (created_at);
    `);
  }

  mute(input: {
    readonly familyId: string;
    readonly appId: string;
    readonly fingerprint: string;
    readonly title: string;
    readonly mode: ErrorMuteMode;
    readonly release?: string | null;
    readonly nowMs?: number;
  }): MutedErrorItem {
    const nowMs = input.nowMs ?? Date.now();
    const mutedAt = new Date(nowMs).toISOString();
    const expiresAt = input.mode === '7d' ? new Date(nowMs + SEVEN_DAYS_MS).toISOString() : null;
    const mutedRelease = input.mode === 'release' ? (input.release?.trim() || 'unknown') : null;
    this.db.run(
      `INSERT INTO error_mutes (family_id, app_id, fingerprint, title, mode, muted_release, expires_at, muted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(family_id) DO UPDATE SET
         app_id = excluded.app_id,
         fingerprint = excluded.fingerprint,
         title = excluded.title,
         mode = excluded.mode,
         muted_release = excluded.muted_release,
         expires_at = excluded.expires_at,
         muted_at = excluded.muted_at`,
      [input.familyId, input.appId, input.fingerprint, input.title.slice(0, 200), input.mode, mutedRelease, expiresAt, mutedAt],
    );
    return {
      familyId: input.familyId,
      appId: input.appId,
      fingerprint: input.fingerprint,
      title: input.title.slice(0, 200),
      mode: input.mode,
      mutedRelease,
      expiresAt,
      mutedAt,
    };
  }

  unmute(familyId: string): boolean {
    return this.db.run('DELETE FROM error_mutes WHERE family_id = ?', [familyId.trim()]).changes > 0;
  }

  getMute(familyId: string): MutedErrorItem | null {
    const row = this.db.query<MuteRow, [string]>('SELECT * FROM error_mutes WHERE family_id = ?').get(familyId);
    return row ? rowToMute(row) : null;
  }

  listMutes(appIds?: readonly string[], nowMs = Date.now()): MutedErrorItem[] {
    const rows = appIds?.length
      ? this.db.query<MuteRow, string[]>(
          `SELECT * FROM error_mutes WHERE app_id IN (${appIds.map(() => '?').join(', ')}) ORDER BY muted_at DESC`,
        ).all(...appIds)
      : this.db.query<MuteRow, []>('SELECT * FROM error_mutes ORDER BY muted_at DESC').all();
    return rows.map(rowToMute).filter(m => !m.expiresAt || Date.parse(m.expiresAt) > nowMs);
  }

  /** Returns the active mute if this error family should stay hidden; automatically wakes on new release or 7d expiry. */
  isMuted(family: Pick<ErrorFamily, 'id' | 'lastRelease'>, nowMs = Date.now()): MutedErrorItem | null {
    const mute = this.getMute(family.id);
    if (!mute) return null;
    if (mute.mode === '7d') {
      return mute.expiresAt && Date.parse(mute.expiresAt) > nowMs ? mute : null;
    }
    if (mute.mode === 'release') {
      const currentRelease = family.lastRelease?.trim() || 'unknown';
      const mutedRelease = mute.mutedRelease?.trim() || 'unknown';
      if (currentRelease !== 'unknown' && mutedRelease !== 'unknown' && currentRelease !== mutedRelease) {
        return null;
      }
      return mute;
    }
    return mute;
  }

  getSnapshot(appId: string): ErrorDeskSnapshot | null {
    const row = this.db.query<SnapshotRow, [string]>(
      'SELECT * FROM error_desk_snapshots WHERE app_id = ?',
    ).get(appId);
    return row ? rowToSnapshot(row) : null;
  }

  listSnapshots(appIds?: readonly string[]): ErrorDeskSnapshot[] {
    const rows = appIds?.length
      ? this.db.query<SnapshotRow, string[]>(
          `SELECT * FROM error_desk_snapshots WHERE app_id IN (${appIds.map(() => '?').join(', ')})`,
        ).all(...appIds)
      : this.db.query<SnapshotRow, []>('SELECT * FROM error_desk_snapshots').all();
    return rows.map(rowToSnapshot);
  }

  saveSnapshot(input: {
    readonly appId: string;
    readonly triggerSignature: string;
    readonly incidents: readonly StoredDeskIncident[];
    readonly model: string | null;
    readonly costCny: number | null;
    readonly generatedAt?: string;
  }): void {
    const generatedAt = input.generatedAt ?? new Date().toISOString();
    const cost = input.costCny != null && Number.isFinite(input.costCny) ? input.costCny : null;
    this.db.run(
      `INSERT INTO error_desk_snapshots (app_id, trigger_signature, incidents_json, model, cost_cny, generated_at, error, error_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT(app_id) DO UPDATE SET
         trigger_signature = excluded.trigger_signature,
         incidents_json = excluded.incidents_json,
         model = excluded.model,
         cost_cny = excluded.cost_cny,
         generated_at = excluded.generated_at,
         error = NULL,
         error_at = NULL`,
      [input.appId, input.triggerSignature, JSON.stringify(input.incidents), input.model, cost, generatedAt],
    );
  }

  recordRunError(appId: string, error: string, model: string | null, costCny: number | null, familyCount: number): void {
    const now = new Date().toISOString();
    const cost = costCny != null && Number.isFinite(costCny) ? costCny : null;
    const msg = error.slice(0, 400);
    const existing = this.getSnapshot(appId);
    if (existing) {
      this.db.run(
        'UPDATE error_desk_snapshots SET error = ?, error_at = ? WHERE app_id = ?',
        [msg, now, appId],
      );
    } else {
      this.db.run(
        `INSERT INTO error_desk_snapshots (app_id, trigger_signature, incidents_json, model, cost_cny, generated_at, error, error_at)
         VALUES (?, '', '[]', ?, ?, ?, ?, ?)`,
        [appId, model, cost, now, msg, now],
      );
    }
    this.recordRun({ appId, model, costCny: cost, familyCount, incidentCount: 0, error: msg, createdAt: now });
  }

  recordRun(input: {
    readonly appId: string;
    readonly model: string | null;
    readonly costCny: number | null;
    readonly familyCount: number;
    readonly incidentCount: number;
    readonly error?: string | null;
    readonly createdAt?: string;
  }): void {
    const cost = input.costCny != null && Number.isFinite(input.costCny) ? input.costCny : null;
    this.db.run(
      `INSERT INTO error_desk_runs (app_id, model, cost_cny, family_count, incident_count, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        input.appId,
        input.model,
        cost,
        Math.max(0, Math.trunc(input.familyCount)),
        Math.max(0, Math.trunc(input.incidentCount)),
        input.error?.slice(0, 400) ?? null,
        input.createdAt ?? new Date().toISOString(),
      ],
    );
  }

  costSince(startedAt: string): number {
    return this.db.query<{ total: number }, [string]>(
      'SELECT COALESCE(SUM(cost_cny), 0) AS total FROM error_desk_runs WHERE created_at >= ?',
    ).get(startedAt)!.total;
  }
}
