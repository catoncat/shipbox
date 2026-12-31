import { askReporter } from './db-inquiries';
import { reviewObservation } from './db-observations';
import { actOnDelivery } from './delivery';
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
  type ParsedReporterReplyInput,
  parseAppId,
} from '../../core/src/validation';
import type { InboxBackups } from './backup';
import { AssetRepo, type CreateAssetInput, type StoredAssetBinary } from './db-assets';
import { eraseFeedback, findPerson, type Person } from './db-erase';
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
  type AdminReply,
  type CountFeedbackFilter,
  type ListFeedbackFilter,
  ThreadRepo,
  type UpdateFeedbackPatch,
} from './db-threads';

export type ScreenshotExt = 'webp' | 'png' | 'jpeg';
export type { Person } from './db-erase';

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
  private readonly dataDir: string;
  private readonly shotsDir: string;
  private readonly assets: AssetRepo;
  private readonly errors: ErrorRepo;
  private readonly events: EventRepo;
  private readonly threads: ThreadRepo;

  constructor(dataDir: string) {
    const resolvedDir = path.resolve(dataDir);
    this.dataDir = resolvedDir;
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
    const cols = this.db.query<{ name: string }, []>(`PRAGMA table_xinfo(${table})`).all();
    if (!cols.some(c => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
        confirmed_at TEXT,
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

      CREATE TABLE IF NOT EXISTS pending_app_plans (
        thread_id TEXT PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_deliveries (
        thread_id TEXT PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
        data TEXT NOT NULL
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
    this.ensureColumn('feedback_messages', 'reply_action', 'TEXT');
    this.ensureColumn('feedback_messages', 'author_key', 'TEXT');
    this.ensureColumn('feedback', 'confirmed_at', 'TEXT');
    this.ensureColumn('feedback', 'title', "TEXT NOT NULL DEFAULT ''");
    // The source is derived once for list filters, individual receipts and old clients.
    this.ensureColumn('feedback', 'source', `TEXT GENERATED ALWAYS AS (
      COALESCE(NULLIF(json_extract(context_json,'$.extra.source'), ''), CASE
        WHEN title LIKE '[夜间巡检]%' THEN 'audit'
        WHEN route='/mcp/report_friction' THEN 'external' ELSE 'user' END)
    ) VIRTUAL`);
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
    // JSON array of groups whose viewers may see the thread; '[]' = reporter + admins only; NULL = legacy (context.group).
    this.ensureColumn('feedback', 'audience_groups_json', 'TEXT');
    this.ensureColumn('feedback', 'inquiry_key', 'TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS inquiry_once ON feedback(app_id,inquiry_key) WHERE inquiry_key IS NOT NULL');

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

  deliveryPeople(appId?: string) {
    return this.db.query<import('../../core/src/delivery').DeliveryPeople, string[]>(`
      SELECT count(DISTINCT f.reporter_key) received,
        count(DISTINCT CASE WHEN json_extract(d.data,'$.clicked')=1 THEN f.reporter_key END) clicked,
        count(DISTINCT CASE WHEN json_extract(d.data,'$.state')='created' THEN f.reporter_key END) created,
        count(DISTINCT CASE WHEN json_extract(d.data,'$.requestedPublic')=1 THEN f.reporter_key END) requestedPublic
      FROM app_deliveries d JOIN feedback f ON f.id=d.thread_id
      WHERE f.reporter_key LIKE 'sub:%' ${appId ? 'AND f.app_id=?' : ''}
    `).get(...(appId ? [appId] : []));
  }

  recordCreateClick(appId: string, id: string, owner: string) {
    this.db.run(`UPDATE app_deliveries SET data=json_set(data,'$.clicked',1)
      WHERE thread_id=? AND json_extract(data,'$.clicked') IS NULL AND EXISTS (
        SELECT 1 FROM feedback WHERE id=thread_id AND app_id=? AND reporter_key=?
      )`, [id,appId,owner]);
  }

  getRequirementsDigest(opts: RequirementsDigestOptions = {}): RequirementsDigestResponse {
    return getRequirementsDigest(this.db, opts);
  }

  // Admin-only receipts and signed subjects never appear in public thread DTOs.
  replyReceipt(id: string, key: string): string | null {
    return this.threads.messageIdForKey(id, 'admin:' + key) ?? null;
  }

  askReporter(input: Record<string, unknown>, key?: string) {
    return askReporter(this.db, input, key);
  }

  feedbackSubject(id: string, appId: string): string | null {
    const key = this.db.query<{ k: string }, [string, string]>(
      'SELECT reporter_key AS k FROM feedback WHERE id=? AND app_id=?',
    ).get(id, appId)?.k;
    const prefix = 'sub:' + appId + ':';
    return key?.startsWith(prefix) ? key.slice(prefix.length) || null : null;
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

  reviewObservation(id: string, decision: 'confirm' | 'dismiss'): boolean {
    return this.events.runInTransaction(record => reviewObservation(this.db, record, id, decision));
  }

  deliveryAction(appId: string, owner: string, id: string, body: Record<string, unknown>) {
    if (body.action === 'claimFeedback') {
      const claim = { appId, owner, conversation: String(body.conversation ?? '') };
      const accepted = this.events.runInTransaction(record => reviewObservation(this.db, record, id, 'confirm', claim));
      return accepted ? { delegated: true } : null;
    }
    return this.events.runInTransaction(() => actOnDelivery(this.db, this, appId, owner, id, body));
  }

  addAdminReply(threadId: string, reply: AdminReply) {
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
    access?: { readonly peek?: boolean; readonly viewScope?: 'self' | 'group' | 'shop' | 'all'; readonly allowedShops?: readonly string[] },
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

  /** Days that closed feedback is kept after its last change. Null keeps it forever. */
  get keepDays(): number | null {
    const row = this.db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'keep_days'").get();
    return row ? Number(row.value) : null;
  }

  set keepDays(days: number | null) {
    if (days === null) this.db.run("DELETE FROM settings WHERE key = 'keep_days'");
    else this.db.run("INSERT INTO settings (key, value) VALUES ('keep_days', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [String(days)]);
  }

  /** Closed feedback without a change in this many days. Open feedback stays, however old it is. */
  listExpired(days: number): { readonly id: string; readonly appId: string }[] {
    return this.db.query<{ id: string; appId: string }, [string]>(
      "SELECT id, app_id AS appId FROM feedback WHERE status IN ('resolved', 'wontfix') AND updated_at < ?",
    ).all(new Date(Date.now() - days * 86_400_000).toISOString());
  }

  deleteExpired(): number {
    const days = this.keepDays;
    const expired = days === null ? [] : this.listExpired(days);
    for (const { id, appId } of expired) this.erase({ appId, reporterKey: null, threadIds: [id] });
    if (expired.length) this.compact();
    return expired.length;
  }

  findPerson(query: Parameters<typeof findPerson>[1]): Person | null {
    return findPerson(this.db, query);
  }

  /** Deletes all data of a person here and in the backups. Backups go first, so a failure there leaves this data for another try. */
  deletePerson(person: Person, backups: InboxBackups): number {
    backups.edit((db, dir) => {
      eraseFeedback(db, dir, person);
      db.run('VACUUM');
    });
    const files = this.erase(person);
    this.compact();
    return files;
  }

  /** Deleted text stays in free pages and in the write-ahead log until both are rewritten. */
  private compact() {
    this.db.run('VACUUM');
    this.db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  private erase(person: Omit<Person, 'name'>): number {
    return this.events.runInTransaction(record => {
      const { assetIds, commented } = eraseFeedback(this.db, this.dataDir, person);
      // The daemon removes its copies when it reads this. A thread this person only commented on stays.
      const threads = [...person.threadIds.map(id => ({ id, remains: false })), ...commented.map(id => ({ id, remains: true }))];
      for (const [i, { id, remains }] of threads.entries()) {
        record({ eventType: 'feedback.deleted', appId: person.appId, threadId: id, payload: { remains, ...(i ? {} : { assetIds }) } });
      }
      return assetIds.length;
    });
  }

  listEventsSince(sinceId: number, options?: ListEventsOptions): InboxEventRecord[] {
    return this.events.listEventsSince(sinceId, options);
  }

  subscribeEvents(listener: (ev: InboxEventRecord) => void, onClose?: () => void): () => void {
    return this.events.subscribe(listener, onClose);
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
