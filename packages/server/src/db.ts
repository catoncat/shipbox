import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateReporterSecret } from '../../core/src/reporter-auth';
import type {
  AssetSummary,
  CorrelatedErrorSummary,
  ErrorEventIngest,
  ErrorGroupDetail,
  ErrorGroupSummary,
  FeedbackDetailRecord,
  FeedbackKind,
  FeedbackSubmissionInput,
  FeedbackSummaryItem,
  ParsedErrorEvent,
  ReporterThreadDetail,
  ReporterThreadSummary,
  RequirementsDigestResponse,
} from '../../core/src/types';
import {
  BoundaryValidationError,
  type DecodedScreenshot,
  isImageAssetExt,
  normalizeAssetExt,
  type ParsedAdminReplyInput,
  type ParsedReporterReplyInput,
  parseAppId,
} from '../../core/src/validation';
import { AssetRepo, type CreateAssetInput, type StoredAssetBinary } from './db-assets';
import {
  ErrorRepo,
  type IngestErrorResult,
  type ListErrorGroupsFilter,
  type UpdateErrorGroupPatch,
} from './db-errors';
import {
  EventRepo,
  type InboxEventRecord,
  type InboxEventType,
  type ListEventsOptions,
  type RecordEventInput,
} from './db-events';
import { getRequirementsDigest, type RequirementsDigestOptions } from './db-requirements';
import {
  type CountFeedbackFilter,
  type ListFeedbackFilter,
  ThreadRepo,
  type UpdateFeedbackPatch,
} from './db-threads';

export type ScreenshotExt = 'webp' | 'png' | 'jpeg';
export type {
  CountFeedbackFilter,
  CreateAssetInput,
  InboxEventRecord,
  InboxEventType,
  IngestErrorResult,
  ListErrorGroupsFilter,
  ListEventsOptions,
  ListFeedbackFilter,
  RecordEventInput,
  RequirementsDigestOptions,
  StoredAssetBinary,
  UpdateErrorGroupPatch,
  UpdateFeedbackPatch,
};

export interface AppRecord {
  readonly appId: string;
  readonly name: string;
  readonly ingestKey: string;
  readonly reporterSecret: string;
  readonly allowedOrigins: readonly string[];
  readonly requireAssertion: boolean;
  readonly createdAt: string;
}

export interface UpsertAppInput {
  readonly appId: string;
  readonly name: string;
  readonly ingestKey?: string;
  readonly reporterSecret?: string;
  readonly allowedOrigins: readonly string[];
  readonly requireAssertion?: boolean;
}

export interface CreateFeedbackInput {
  readonly submission: FeedbackSubmissionInput;
  readonly screenshot?: DecodedScreenshot;
  readonly reporterKey?: string | null;
  readonly reporterName?: string;
}

export interface ScreenshotAsset {
  readonly ext: ScreenshotExt;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

interface AppRow {
  app_id: string;
  name: string;
  ingest_key: string;
  reporter_secret: string | null;
  allowed_origins_json: string;
  require_assertion: number | null;
  created_at: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const ALLOWED_SCREENSHOT_EXTS = new Set<string>(['webp', 'png', 'jpeg']);

export const generateIngestKey = (): string => `sbk_${randomBytes(24).toString('hex')}`;

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

const toScreenshotExt = (raw: string | null): ScreenshotExt | null =>
  raw && ALLOWED_SCREENSHOT_EXTS.has(raw) ? (raw as ScreenshotExt) : null;

function rowToApp(row: AppRow): AppRecord {
  return {
    appId: row.app_id,
    name: row.name,
    ingestKey: row.ingest_key,
    reporterSecret: row.reporter_secret || '',
    allowedOrigins: parseJson<string[]>(row.allowed_origins_json, []),
    requireAssertion: row.require_assertion === 1,
    createdAt: row.created_at,
  };
}

export class InboxStore {
  private readonly db: Database;
  private readonly shotsDir: string;
  private readonly assets: AssetRepo;
  private readonly errors: ErrorRepo;
  private readonly events: EventRepo;
  private readonly threads: ThreadRepo;

  constructor(dataDir: string) {
    const resolvedDir = path.resolve(dataDir);
    this.shotsDir = path.resolve(resolvedDir, 'shots');
    mkdirSync(this.shotsDir, { recursive: true });
    this.db = new Database(path.resolve(resolvedDir, 'inbox.db'), { create: true });
    this.assets = new AssetRepo(this.db, resolvedDir);
    this.errors = new ErrorRepo(this.db);
    this.events = new EventRepo(this.db);
    this.threads = new ThreadRepo(
      this.db,
      this.assets,
      this.events,
      this.errors,
      (id, shot) => this.writeShotAtomic(id, shot),
      (filePath) => { try { if (existsSync(filePath)) unlinkSync(filePath); } catch {} },
    );
    this.initSchema();
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!cols.some(c => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS apps (
        app_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ingest_key TEXT NOT NULL,
        reporter_secret TEXT,
        allowed_origins_json TEXT NOT NULL,
        require_assertion INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(app_id),
        status TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        route TEXT NOT NULL,
        page_title TEXT NOT NULL,
        viewport_json TEXT NOT NULL,
        annotation_json TEXT,
        anchors_json TEXT NOT NULL,
        context_json TEXT,
        diagnostics_json TEXT NOT NULL,
        screenshot_ext TEXT,
        resolution_note TEXT,
        resolved_commit TEXT,
        release_note_id TEXT,
        reporter_key TEXT,
        reporter_name TEXT,
        unread_by_reporter INTEGER NOT NULL DEFAULT 0,
        progress_note TEXT,
        primary_asset_id TEXT,
        client_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(app_id),
        reporter_key TEXT,
        kind TEXT NOT NULL,
        ext TEXT NOT NULL,
        mime TEXT NOT NULL,
        original_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        linked_thread_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feedback_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        quick_replies_json TEXT,
        client_message_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feedback_evidences (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES feedback_messages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        route TEXT NOT NULL,
        page_title TEXT NOT NULL,
        anchor_label TEXT NOT NULL,
        note TEXT NOT NULL,
        viewport_json TEXT,
        annotation_json TEXT,
        anchors_json TEXT,
        diagnostics_json TEXT,
        asset_id TEXT REFERENCES assets(id),
        created_at TEXT NOT NULL
      );
    `);

    // Safe additive migrations for existing v0.1 databases
    this.ensureColumn('apps', 'reporter_secret', 'TEXT');
    this.ensureColumn('apps', 'require_assertion', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('feedback', 'title', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('feedback', 'reporter_key', 'TEXT');
    this.ensureColumn('feedback', 'reporter_name', 'TEXT');
    this.ensureColumn('feedback', 'unread_by_reporter', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('feedback', 'progress_note', 'TEXT');
    this.ensureColumn('feedback', 'primary_asset_id', 'TEXT');
    this.ensureColumn('feedback', 'client_message_id', 'TEXT');
    this.ensureColumn('feedback', 'kind', "TEXT NOT NULL DEFAULT 'feedback'");
    this.ensureColumn('feedback', 'topic', 'TEXT');
    this.ensureColumn('feedback', 'priority', 'TEXT');
    this.ensureColumn('feedback', 'ai_summary', 'TEXT');
    this.ensureColumn('feedback', 'related_ids_json', 'TEXT');
    this.ensureColumn('feedback', 'digest_updated_at', 'TEXT');

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_feedback_app_status_created
        ON feedback (app_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_feedback_app_reporter_updated
        ON feedback (app_id, reporter_key, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_feedback_app_kind_status
        ON feedback (app_id, kind, status, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_app_reporter_client_msg
        ON feedback (app_id, COALESCE(reporter_key, ''), client_message_id) WHERE client_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_thread_created
        ON feedback_messages (thread_id, created_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_thread_client_msg
        ON feedback_messages (thread_id, client_message_id) WHERE client_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_evidences_thread_msg
        ON feedback_evidences (thread_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_assets_orphans
        ON assets (linked_thread_id, created_at);
    `);

    // Backfill reporter_secret for pre-v0.2 apps
    const appsMissingSecret = this.db.query<{ app_id: string }, []>(
      "SELECT app_id FROM apps WHERE reporter_secret IS NULL OR reporter_secret = ''",
    ).all();
    for (const row of appsMissingSecret) {
      this.db.run('UPDATE apps SET reporter_secret = ? WHERE app_id = ?', [generateReporterSecret(), row.app_id]);
    }

    // Initialize durable event log and error inbox tables & indexes
    this.events.initSchema();
    this.errors.initSchema();

    // Backfill initial reporter messages for legacy v0.1 feedback rows
    this.threads.backfillLegacyThreads();
  }

  private resolveShotPath(id: string, ext: ScreenshotExt): string {
    if (!SAFE_ID_RE.test(id) || !ALLOWED_SCREENSHOT_EXTS.has(ext)) {
      throw new BoundaryValidationError('invalid_screenshot_path', 'Invalid screenshot path component');
    }
    const resolved = path.resolve(this.shotsDir, `${id}.${ext}`);
    if (!resolved.startsWith(`${this.shotsDir}${path.sep}`)) {
      throw new BoundaryValidationError('invalid_screenshot_path', 'Screenshot path escapes storage root');
    }
    return resolved;
  }

  private writeShotAtomic(id: string, screenshot: DecodedScreenshot): string {
    const target = this.resolveShotPath(id, screenshot.ext);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, screenshot.bytes, { mode: 0o600 });
      renameSync(tmp, target);
      return target;
    } catch (err) {
      if (existsSync(tmp)) unlinkSync(tmp);
      throw err;
    }
  }

  upsertApp(input: UpsertAppInput): AppRecord {
    const appId = parseAppId(input.appId);
    const name = input.name.trim().slice(0, 120);
    if (!name) throw new BoundaryValidationError('invalid_app_name', 'App name is required');
    const existing = this.getApp(appId);
    const ingestKey = input.ingestKey?.trim() || existing?.ingestKey || generateIngestKey();
    const reporterSecret = input.reporterSecret?.trim() || existing?.reporterSecret || generateReporterSecret();
    const allowedOrigins = [...new Set(input.allowedOrigins.map((o) => o.trim()).filter(Boolean))];
    const requireAssertion = input.requireAssertion ?? existing?.requireAssertion ?? false;
    const createdAt = existing?.createdAt ?? new Date().toISOString();

    this.db.run(
      `INSERT INTO apps (app_id, name, ingest_key, reporter_secret, allowed_origins_json, require_assertion, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET
         name = excluded.name,
         ingest_key = excluded.ingest_key,
         reporter_secret = excluded.reporter_secret,
         allowed_origins_json = excluded.allowed_origins_json,
         require_assertion = excluded.require_assertion`,
      [appId, name, ingestKey, reporterSecret, JSON.stringify(allowedOrigins), requireAssertion ? 1 : 0, createdAt],
    );
    return { appId, name, ingestKey, reporterSecret, allowedOrigins, requireAssertion, createdAt };
  }

  getApp(appId: string): AppRecord | null {
    const row = this.db.query<AppRow, [string]>(
      'SELECT app_id, name, ingest_key, reporter_secret, allowed_origins_json, require_assertion, created_at FROM apps WHERE app_id = ?',
    ).get(appId);
    return row ? rowToApp(row) : null;
  }

  listApps(): AppRecord[] {
    const rows = this.db.query<AppRow, []>(
      'SELECT app_id, name, ingest_key, reporter_secret, allowed_origins_json, require_assertion, created_at FROM apps ORDER BY created_at ASC, app_id ASC',
    ).all();
    return rows.map(rowToApp);
  }

  createAsset(input: CreateAssetInput): AssetSummary {
    return this.assets.createAsset(input);
  }

  getAssetBinary(id: string): StoredAssetBinary | null {
    return this.assets.getAssetBinary(id);
  }

  pruneOrphanAssets(maxAgeMs?: number, nowMs?: number): number {
    return this.assets.pruneOrphanAssets(maxAgeMs, nowMs);
  }

  createFeedback(input: CreateFeedbackInput): FeedbackDetailRecord {
    return this.threads.createFeedback(input).record;
  }

  createFeedbackWithView(input: CreateFeedbackInput): {
    readonly record: FeedbackDetailRecord;
    readonly reporterView: ReporterThreadDetail;
    readonly deduplicated: boolean;
  } {
    return this.threads.createFeedback(input);
  }

  listFeedback(filter: ListFeedbackFilter = {}): FeedbackSummaryItem[] {
    return this.threads.listFeedback(filter);
  }

  countFeedback(filter: CountFeedbackFilter = {}): number {
    return this.threads.countFeedback(filter);
  }

  getRequirementsDigest(opts: RequirementsDigestOptions = {}): RequirementsDigestResponse {
    return getRequirementsDigest(this.db, opts);
  }

  getFeedback(id: string): FeedbackDetailRecord | null {
    return this.threads.getFeedback(id);
  }

  getScreenshot(id: string): ScreenshotAsset | null {
    const row = this.threads.getRawRow(id);
    if (!row) return null;
    const ext = toScreenshotExt(row.screenshot_ext);
    if (ext) {
      const target = this.resolveShotPath(id, ext);
      if (existsSync(target)) {
        return { ext, mime: `image/${ext}`, bytes: new Uint8Array(readFileSync(target)) };
      }
    }
    if (row.primary_asset_id) {
      const asset = this.assets.getAssetBinary(row.primary_asset_id);
      const assetExt = asset ? normalizeAssetExt(asset.summary.ext) : null;
      if (asset && assetExt && isImageAssetExt(assetExt)) {
        return { ext: assetExt, mime: asset.summary.mime, bytes: asset.bytes };
      }
    }
    return null;
  }

  updateFeedback(id: string, patch: UpdateFeedbackPatch): FeedbackDetailRecord | null {
    return this.threads.updateFeedback(id, patch);
  }

  addAdminReply(threadId: string, reply: ParsedAdminReplyInput): FeedbackDetailRecord | null {
    return this.threads.addAdminReply(threadId, reply);
  }

  canReporterAccessThread(
    appId: string,
    threadId: string,
    access: { readonly reporterKey: string; readonly viewScope?: 'self' | 'group' | 'shop' | 'all'; readonly allowedShops?: readonly string[] },
  ): boolean {
    return this.threads.canReporterAccessThread(appId, threadId, access);
  }

  listReporterThreads(
    appId: string,
    reporterKey: string,
    limit?: number,
    opts?: {
      readonly scope?: 'self' | 'team';
      readonly viewScope?: 'self' | 'group' | 'shop' | 'all';
      readonly allowedShops?: readonly string[];
      readonly kind?: FeedbackKind;
    },
  ): {
    readonly items: ReporterThreadSummary[];
    readonly unreadCount: number;
    readonly viewScope: 'self' | 'group' | 'shop' | 'all';
  } {
    return this.threads.listReporterThreads(appId, reporterKey, limit, opts);
  }

  getReporterThread(
    appId: string,
    reporterKey: string,
    id: string,
    access?: { readonly viewScope?: 'self' | 'group' | 'shop' | 'all'; readonly allowedShops?: readonly string[] },
  ): ReporterThreadDetail | null {
    return this.threads.getReporterThread(appId, reporterKey, id, access);
  }

  addReporterReply(input: {
    readonly appId: string;
    readonly reporterKey: string;
    readonly reporterName?: string;
    readonly viewScope?: 'self' | 'group' | 'shop' | 'all';
    readonly allowedShops?: readonly string[];
    readonly threadId: string;
    readonly reply: ParsedReporterReplyInput;
  }): ReporterThreadDetail | null {
    return this.threads.addReporterReply(input);
  }

  listEventsSince(sinceId: number, options?: ListEventsOptions): InboxEventRecord[] {
    return this.events.listEventsSince(sinceId, options);
  }

  subscribeEvents(listener: (ev: InboxEventRecord) => void): () => void {
    return this.events.subscribe(listener);
  }

  pruneOldEvents(keepMax?: number): number {
    return this.events.pruneOldEvents(keepMax);
  }

  get eventSubscriberCount(): number {
    return this.events.subscriberCount;
  }

  ingestErrorEvent(input: ErrorEventIngest | ParsedErrorEvent): IngestErrorResult {
    return this.errors.ingestErrorEvent(input);
  }

  listErrorGroups(filter: ListErrorGroupsFilter = {}): ErrorGroupSummary[] {
    return this.errors.listErrorGroups(filter);
  }

  getErrorGroupByKey(key: string, appId?: string): ErrorGroupDetail | null {
    return this.errors.getErrorGroupByKey(key, appId);
  }

  updateErrorGroup(fingerprint: string, patch: UpdateErrorGroupPatch): ErrorGroupDetail | null {
    return this.errors.updateErrorGroup(fingerprint, patch);
  }

  findCorrelatedErrorsForFeedback(
    appId: string,
    requestIds: readonly string[],
    route: string,
    createdAtIso: string,
  ): CorrelatedErrorSummary[] {
    return this.errors.findCorrelatedErrorsForFeedback(appId, requestIds, route, createdAtIso);
  }

  close(): void {
    this.events.clearSubscribers();
    this.db.close();
  }
}
