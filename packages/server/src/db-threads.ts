import { CURRENT_INQUIRY } from './db-inquiries';
import { isUnconfirmedObservation } from '../../core/src/delivery';
import { defaultAuthors, reporterNote } from '../../core/src/reporter-notes';
import { findOpenObservation, OBSERVATION_SQL } from './db-observations';
import { cancelFollowUp, finishPlatform, stageFollowUp } from './mixed-demand';
import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import {
  isClosedFeedbackStatus, type FeedbackContext,
  type FeedbackDetailRecord,
  type FeedbackKind,
  type FeedbackStatus,
  type FeedbackSubmissionInput,
  type FeedbackSummaryItem,
  type ReporterThreadDetail,
  type ReporterThreadSummary,
} from '../../core/src/types';
import {
  BoundaryValidationError,
  type DecodedScreenshot,
  type ParsedAdminReplyInput,
  type ParsedReporterReplyInput,
  parseFeedbackStatus,
} from '../../core/src/validation';
import type { AssetRepo, AssetRow } from './db-assets';
import type { ErrorRepo } from './db-errors';
import type { EventRepo } from './db-events';
import {
  assertTransition,
  buildFeedbackWhere,
  canReporterAccessRow,
  type CountFeedbackFilter,
  deriveAuthor,
  deriveTitle,
  type ReporterAccessRow,
  type ReporterAccessScope,
  type EvidenceDraft,
  type FeedbackRow,
  type ListFeedbackFilter,
  type MessageRow,
  mapRowToDetail,
  mapRowToReporterDetail,
  mapRowToReporterSummary,
  mapRowToSummary,
  parseJson,
  rowKind,
  summarizeText,
  type UpdateFeedbackPatch,
} from './db-thread-mappers';

export type { CountFeedbackFilter, FeedbackRow, ListFeedbackFilter, UpdateFeedbackPatch };

interface AdminReplyResult extends FeedbackDetailRecord {
  readonly messageId?: string;
  readonly replayed: boolean;
}

export interface AdminReply extends ParsedAdminReplyInput {
  readonly idempotencyKey?: string;
  readonly expectedMessageId?: string;
  readonly reopen?: boolean;
  readonly resolutionNote?: string | null;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const generateFeedbackId = (): string => `fb_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
const generateMessageId = (): string => `msg_${Date.now().toString(36)}_${randomBytes(5).toString('hex')}`;
const generateEvidenceId = (): string => `ev_${Date.now().toString(36)}_${randomBytes(5).toString('hex')}`;

const KIND_CHANGE_MESSAGES: Readonly<Record<FeedbackKind, string>> = {
  requirement: reporterNote('toRequirement'),
  feedback: reporterNote('toFeedback'),
};

function collectFeedbackRequestIds(detail: FeedbackDetailRecord): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string) => {
    const clean = raw?.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      ids.push(clean);
    }
  };
  for (const req of detail.diagnostics.failedRequests) {
    add(req.requestId);
  }
  for (const msg of detail.messages ?? []) {
    for (const ev of msg.evidences) {
      for (const req of ev.diagnostics?.failedRequests ?? []) {
        add(req.requestId);
      }
    }
  }
  return ids;
}

export class ThreadRepo {
  constructor(
    private readonly db: Database,
    private readonly assets: AssetRepo,
    private readonly events: EventRepo,
    private readonly errors: ErrorRepo,
    private readonly writeLegacyShot: (id: string, shot: DecodedScreenshot) => string,
    private readonly unlinkFileSafe: (filePath: string) => void,
  ) {}

  private insertEvidences(
    threadId: string, msgId: string, items: readonly EvidenceDraft[],
    fallbackRoute: string, fallbackPageTitle: string, now: string,
  ): void {
    for (const item of items) {
      this.db.run(
        `INSERT INTO feedback_evidences (
           id, thread_id, message_id, kind, route, page_title, anchor_label, note,
           viewport_json, annotation_json, anchors_json, diagnostics_json, asset_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          generateEvidenceId(), threadId, msgId, item.kind,
          item.route ?? fallbackRoute, item.pageTitle ?? fallbackPageTitle,
          item.anchorLabel ?? '', item.note ?? '',
          item.viewport ? JSON.stringify(item.viewport) : null,
          item.annotation ? JSON.stringify(item.annotation) : null,
          item.anchors ? JSON.stringify(item.anchors) : null,
          item.diagnostics ? JSON.stringify(item.diagnostics) : null,
          item.assetId ?? null, now,
        ],
      );
    }
  }

  backfillLegacyThreads(): void {
    const rows = this.db.query<FeedbackRow, []>(
      `SELECT f.* FROM feedback f
       LEFT JOIN feedback_messages m ON m.thread_id = f.id
       WHERE m.id IS NULL`,
    ).all();
    for (const row of rows) {
      const ctx = parseJson<FeedbackContext | null>(row.context_json, null);
      const title = row.title?.trim() || summarizeText(row.message, 72);
      if (!row.title?.trim()) {
        this.db.run('UPDATE feedback SET title = ? WHERE id = ?', [title, row.id]);
      }
      this.db.run(
        `INSERT INTO feedback_messages (id, thread_id, role, author, body, quick_replies_json, client_message_id, created_at)
         VALUES (?, ?, 'reporter', ?, ?, NULL, NULL, ?)`,
        [generateMessageId(), row.id, deriveAuthor(ctx, row.reporter_name, row.reporter_key), row.message, row.created_at],
      );
    }
    this.db.run(
      `UPDATE feedback
       SET reporter_name = (
         SELECT m.author FROM feedback_messages m
         WHERE m.thread_id = feedback.id AND m.role = 'reporter' AND m.author != '' AND m.author != 'anonymous'
         ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1
       )
       WHERE reporter_name IS NULL AND (reporter_key LIKE 'sub:%' OR reporter_key LIKE 'u:%')`,
    );
  }

  createFeedback(input: {
    readonly submission: FeedbackSubmissionInput;
    readonly screenshot?: DecodedScreenshot;
    readonly reporterKey?: string | null;
    readonly reporterName?: string;
    /** Groups the reporter belongs to (signed); undefined = host did not say (legacy context.group). */
    readonly reporterMemberOf?: readonly string[];
  }): { readonly record: FeedbackDetailRecord; readonly reporterView: ReporterThreadDetail; readonly deduplicated: boolean } {
    const { submission, screenshot, reporterKey = null, reporterName } = input;
    const audienceGroups: readonly string[] | null = submission.adminsOnly
      ? []
      : input.reporterMemberOf
        ? input.reporterMemberOf
        : null;

    const id = generateFeedbackId();
    const now = new Date().toISOString();
    const normalizedReporterName = reporterName?.trim() || null;
    let writtenShotPath: string | null = null;
    let writtenAssetPath: string | null = null;
    let row: FeedbackRow;
    try {
      row = this.events.runInTransaction((recordEvent) => {
        if (submission.clientMessageId) {
          const dup = reporterKey
            ? this.db.query<FeedbackRow, [string, string, string]>(
                'SELECT * FROM feedback WHERE app_id = ? AND reporter_key = ? AND client_message_id = ? LIMIT 1',
              ).get(submission.appId, reporterKey, submission.clientMessageId)
            : this.db.query<FeedbackRow, [string, string]>(
                'SELECT * FROM feedback WHERE app_id = ? AND reporter_key IS NULL AND client_message_id = ? LIMIT 1',
              ).get(submission.appId, submission.clientMessageId);
          if (dup) return dup;
        }
        const pending = findOpenObservation(this.db, submission, reporterKey);
        if (pending) return pending;
        const items = submission.items ?? [];
        const itemAssetIds = items.map(it => it.assetId).filter((x): x is string => Boolean(x));
        const linkedMap: Map<string, AssetRow> = this.assets.assertAndLinkAssets(
          itemAssetIds, submission.appId, reporterKey, id,
        );
        let inlineAssetId: string | null = null;
        if (screenshot) {
          const createdAsset = this.assets.insertAssetRecord({
            appId: submission.appId, reporterKey, kind: 'screenshot', ext: screenshot.ext,
            originalName: `screenshot.${screenshot.ext}`, bytes: screenshot.bytes, linkedThreadId: id,
          });
          writtenAssetPath = createdAsset.filePath;
          inlineAssetId = createdAsset.summary.id;
          writtenShotPath = this.writeLegacyShot(id, screenshot);
        }
        const primaryAssetId =
          this.assets.findPrimaryImageAssetId(linkedMap, items.map(it => it.assetId))
          ?? inlineAssetId;
        const title = deriveTitle(submission);
        const pageTitle = submission.pageTitle ?? '';
        const kind: FeedbackKind = submission.kind ?? 'feedback';

        this.db.run(
          `INSERT INTO feedback (
             id, app_id, status, title, message, route, page_title,
             viewport_json, annotation_json, anchors_json, context_json, diagnostics_json,
             screenshot_ext, resolution_note, resolved_commit, release_note_id,
             reporter_key, reporter_name, unread_by_reporter, progress_note, primary_asset_id, client_message_id,
             kind, audience_groups_json, created_at, updated_at
           ) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id, submission.appId, title, submission.message, submission.route, pageTitle,
            JSON.stringify(submission.viewport),
            submission.annotation ? JSON.stringify(submission.annotation) : null,
            JSON.stringify(submission.anchors ?? []),
            submission.context ? JSON.stringify(submission.context) : null,
            JSON.stringify(submission.diagnostics ?? { consoleErrors: [], failedRequests: [] }),
            screenshot?.ext ?? null, reporterKey, normalizedReporterName,
            kind === 'requirement' ? reporterNote('requirementSaved') : null,
            primaryAssetId, submission.clientMessageId ?? null,
            kind, audienceGroups ? JSON.stringify(audienceGroups) : null, now, now,
          ],
        );

        const msgId = generateMessageId();
        const author = deriveAuthor(submission.context ?? null, normalizedReporterName, reporterKey);
        this.db.run(
          `INSERT INTO feedback_messages (id, thread_id, role, author, author_key, body, quick_replies_json, client_message_id, created_at)
           VALUES (?, ?, 'reporter', ?, ?, ?, NULL, ?, ?)`,
          [msgId, id, author, reporterKey, submission.message, submission.clientMessageId ?? null, now],
        );

        const evidenceSources = items.length > 0
          ? items
          : (inlineAssetId || submission.annotation
              ? [{
                  kind: 'frame' as const, route: submission.route, pageTitle, anchorLabel: '', note: submission.message,
                  viewport: submission.viewport, annotation: submission.annotation, anchors: submission.anchors ?? [],
                  diagnostics: submission.diagnostics ?? { consoleErrors: [], failedRequests: [] }, assetId: inlineAssetId ?? undefined,
                }]
              : []);

        this.insertEvidences(id, msgId, evidenceSources, submission.route, pageTitle, now);
        const created = this.getRawRow(id)!;
        if (isUnconfirmedObservation(created)) return created;
        recordEvent({
          eventType: 'feedback.created', appId: submission.appId, threadId: id, createdAt: now,
          payload: {
            messageId: msgId, source: created.source, title, route: submission.route, pageTitle, author, status: 'open', kind,
            evidenceCount: evidenceSources.length, hasScreenshot: Boolean(screenshot?.ext || primaryAssetId),
          },
        });
        return created;
      });
    } catch (err) {
      if (writtenShotPath) this.unlinkFileSafe(writtenShotPath);
      if (writtenAssetPath) this.unlinkFileSafe(writtenAssetPath);
      throw err;
    }

    return {
      record: mapRowToDetail(this.db, this.assets, row),
      reporterView: mapRowToReporterDetail(this.db, this.assets, row),
      deduplicated: row.id !== id,
    };
  }

  listFeedback(filter: ListFeedbackFilter = {}): FeedbackSummaryItem[] {
    const { where, params } = buildFeedbackWhere(filter);
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const rows = this.db.query<FeedbackRow, (string | number)[]>(
      `SELECT * FROM feedback ${where} ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, limit);
    return rows.map(r => mapRowToSummary(this.db, r));
  }

  countFeedback(filter: CountFeedbackFilter = {}): number {
    const { where, params } = buildFeedbackWhere(filter);
    const row = this.db.query<{ total: number }, string[]>(
      `SELECT COUNT(*) AS total FROM feedback ${where}`,
    ).get(...params);
    return row?.total ?? 0;
  }

  getFeedback(id: string): FeedbackDetailRecord | null {
    const row = this.getRawRow(id);
    if (!row) return null;
    const detail = mapRowToDetail(this.db, this.assets, row);
    const requestIds = collectFeedbackRequestIds(detail);
    const { items, matchedByRequestIdFingerprints } = this.errors.findCorrelatedErrorsDetailed(
      row.app_id,
      requestIds,
      row.route,
      row.created_at,
    );
    for (const fp of matchedByRequestIdFingerprints) {
      this.errors.linkThreadToErrorGroup(fp, row.id);
    }
    if (items.length === 0) return detail;
    return {
      ...detail,
      diagnostics: {
        ...detail.diagnostics,
        correlatedErrors: items,
      },
    };
  }

  getRawRow(id: string): FeedbackRow | null {
    if (!SAFE_ID_RE.test(id)) return null;
    return this.db.query<FeedbackRow, [string]>('SELECT * FROM feedback WHERE id = ?').get(id) ?? null;
  }

  canReporterAccessThread(appId: string, threadId: string, access: ReporterAccessScope): boolean {
    if (!SAFE_ID_RE.test(threadId)) return false;
    const row = this.db.query<FeedbackRow, [string, string]>(
      'SELECT * FROM feedback WHERE id = ? AND app_id = ? AND ' + CURRENT_INQUIRY,
    ).get(threadId, appId);
    return Boolean(row && canReporterAccessRow(row, access));
  }

  listReporterThreads(
    appId: string,
    reporterKey: string,
    limit = 50,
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
    const clamped = Math.min(100, Math.max(1, Math.trunc(limit)));
    const viewScope = opts?.viewScope ?? 'self';
    const isScopedGroup = viewScope === 'group' || viewScope === 'shop';
    const wantTeam = opts?.scope === 'team' && (viewScope === 'all' || (isScopedGroup && Boolean(opts?.allowedShops?.length)));
    const visible = 'AND ' + CURRENT_INQUIRY + ' AND NOT ' + OBSERVATION_SQL + (opts?.kind ? ' AND kind = ?' : '');
    const kindParams: string[] = opts?.kind ? [opts.kind] : [];
    const orderSql = `ORDER BY
         CASE
           WHEN status = 'needs_info' THEN 0
           WHEN status IN ('open', 'in_progress') THEN 1
           ELSE 2
         END ASC,
         updated_at DESC, created_at DESC, rowid DESC`;
    let rows: FeedbackRow[];
    if (wantTeam && viewScope === 'all') {
      rows = this.db.query<FeedbackRow, (string | number)[]>(
        `SELECT * FROM feedback WHERE app_id = ? AND (inquiry_key IS NULL OR reporter_key = ?) ${visible} ${orderSql} LIMIT ?`,
      ).all(appId, reporterKey, ...kindParams, clamped);
    } else if (wantTeam && isScopedGroup) {
      const access: ReporterAccessScope = { reporterKey, viewScope, allowedShops: opts?.allowedShops };
      // Stream permission columns first so activity in other shops cannot push readable rows past a pre-filter SQL LIMIT.
      using candidates = this.db.prepare<ReporterAccessRow & { id: string }, string[]>(
        `SELECT id, reporter_key, inquiry_key, audience_groups_json,
          CASE WHEN audience_groups_json IS NULL THEN context_json END AS context_json
         FROM feedback WHERE app_id = ? ${visible} ${orderSql}`,
      );
      const readRow = this.db.query<FeedbackRow, [string, string]>('SELECT * FROM feedback WHERE app_id = ? AND id = ?');
      rows = [];
      for (const candidate of candidates.iterate(appId, ...kindParams)) {
        if (!canReporterAccessRow(candidate, access)) continue;
        const row = readRow.get(appId, candidate.id);
        if (row) rows.push(row);
        if (rows.length >= clamped) break;
      }
    } else {
      rows = this.db.query<FeedbackRow, (string | number)[]>(
        `SELECT * FROM feedback WHERE app_id = ? AND reporter_key = ? ${visible} ${orderSql} LIMIT ?`,
      ).all(appId, reporterKey, ...kindParams, clamped);
    }
    const unreadRow = this.db.query<{ cnt: number }, [string, string]>(
      `SELECT COUNT(*) AS cnt FROM feedback WHERE app_id = ? AND reporter_key = ? AND unread_by_reporter = 1 AND ${CURRENT_INQUIRY} AND NOT ${OBSERVATION_SQL}`,
    ).get(appId, reporterKey);
    return {
      items: rows.map(r => mapRowToReporterSummary(this.db, r, reporterKey)),
      unreadCount: unreadRow?.cnt ?? 0,
      viewScope,
    };
  }

  getReporterThread(
    appId: string,
    reporterKey: string,
    id: string,
    access?: { readonly peek?: boolean; readonly viewScope?: 'self' | 'group' | 'shop' | 'all'; readonly allowedShops?: readonly string[] },
  ): ReporterThreadDetail | null {
    if (!SAFE_ID_RE.test(id)) return null;
    const row = this.db.query<FeedbackRow, [string, string]>(
      'SELECT * FROM feedback WHERE id = ? AND app_id = ? AND ' + CURRENT_INQUIRY,
    ).get(id, appId);
    if (!row || !canReporterAccessRow(row, { reporterKey, ...access })) return null;
    if (!access?.peek && row.reporter_key === reporterKey && row.unread_by_reporter === 1) {
      this.db.run('UPDATE feedback SET unread_by_reporter = 0 WHERE id = ?', [id]);
    }
    return mapRowToReporterDetail(this.db, this.assets, row, reporterKey);
  }

  // Run in the write transaction, after deduplication and before any side effects.
  private checkLatestMessage(thread: FeedbackRow, { expectedMessageId: expectedId, reopen }: UpdateFeedbackPatch) {
    if (!expectedId) return;
    const latest = this.db.query<MessageRow, [string]>(
      "SELECT * FROM feedback_messages WHERE thread_id = ? AND role != 'system' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(thread.id);
    if (latest?.id !== expectedId || (!reopen && isClosedFeedbackStatus(thread.status))) {
      throw new BoundaryValidationError('feedback_changed', 'Feedback changed since the last read', 412);
    }
    return latest;
  }

  messageIdForKey(threadId: string, clientMessageId?: string): string | undefined {
    if (!clientMessageId) return;
    return this.db.query<{ id: string }, [string, string]>(
      'SELECT id FROM feedback_messages WHERE thread_id = ? AND client_message_id = ?',
    ).get(threadId, clientMessageId)?.id;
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
    if (!SAFE_ID_RE.test(input.threadId)) return null;
    return this.events.runInTransaction((recordEvent): ReporterThreadDetail | null => {
      const existing = this.db.query<FeedbackRow, [string, string]>(
        'SELECT * FROM feedback WHERE id = ? AND app_id = ? AND ' + CURRENT_INQUIRY + ' AND NOT ' + OBSERVATION_SQL,
      ).get(input.threadId, input.appId);
      if (!existing || !canReporterAccessRow(existing, input)) return null;
      const isOwner = existing.reporter_key === input.reporterKey;

      if (this.messageIdForKey(existing.id, input.reply.clientMessageId)) {
        return mapRowToReporterDetail(this.db, this.assets, existing, input.reporterKey);
      }

      if (existing.inquiry_key && (existing.status !== 'needs_info' || !input.reply.body.trim())) {
        throw new BoundaryValidationError('inquiry_unavailable', 'A pending question requires one text answer', 409);
      }
      const expectedMessageId = input.reply.actionFor;
      const offer = this.checkLatestMessage(existing, { expectedMessageId });
      if (expectedMessageId) {
        if (!isOwner) throw new BoundaryValidationError('owner_required', 'Only the reporter can confirm', 403);
        if (existing.status !== 'needs_info' || !offer?.reply_action) {
          throw new BoundaryValidationError('feedback_changed', 'This action is no longer available', 412);
        }
      }
      const now = new Date().toISOString();
      const assetIds = input.reply.items.map(it => it.assetId).filter((x): x is string => Boolean(x));
      const linkedMap = this.assets.assertAndLinkAssets(assetIds, input.appId, input.reporterKey, existing.id);

      const ctx = parseJson<FeedbackContext | null>(existing.context_json, null);
      const author = isOwner
        ? (input.reporterName || deriveAuthor(ctx, existing.reporter_name, existing.reporter_key))
        : (input.reporterName || defaultAuthors.teammate);
      const msgId = generateMessageId();
      this.db.run(
        `INSERT INTO feedback_messages (id, thread_id, role, author, author_key, body, quick_replies_json, client_message_id, created_at)
         VALUES (?, ?, 'reporter', ?, ?, ?, NULL, ?, ?)`,
        [msgId, existing.id, author, input.reporterKey, input.reply.body, input.reply.clientMessageId ?? null, now],
      );

      this.insertEvidences(existing.id, msgId, input.reply.items, existing.route, existing.page_title, now);

      if (existing.inquiry_key) {
        this.db.run("UPDATE feedback SET status='resolved', unread_by_reporter=0, updated_at=? WHERE id=?", [now, existing.id]);
        return this.getReporterThread(input.appId, input.reporterKey, existing.id, { peek: true });
      }
      if (offer?.reply_action === 'confirm_resolution') {
        // A confirmation updates the thread without sending another message through triage.
        this.updateFeedback(existing.id, { status: 'resolved', resolutionNote: offer.body });
        return this.getReporterThread(input.appId, input.reporterKey, existing.id);
      }
      if (offer?.reply_action === 'request_public') {
        cancelFollowUp(this.db, existing.id);
        this.db.run("UPDATE app_deliveries SET data=json_set(data,'$.requestedPublic',1) WHERE thread_id=?", [existing.id]);
      }
      const curStatus = parseFeedbackStatus(existing.status);
      const kind = rowKind(existing);
      let nextStatus: FeedbackStatus;
      let nextProgress: string | null;
      if (kind === 'requirement') {
        nextStatus = curStatus === 'in_progress' ? 'in_progress' : 'open';
        nextProgress = nextStatus === 'open' ? reporterNote('requirementAppended') : existing.progress_note;
      } else {
        nextStatus = curStatus === 'needs_info'
          ? 'in_progress'
          : isClosedFeedbackStatus(curStatus) ? 'open' : curStatus;
        nextProgress = curStatus === 'needs_info'
          ? reporterNote(isOwner ? 'replyReceived' : 'teamReplyReceived')
          : isClosedFeedbackStatus(curStatus) ? reporterNote('reopened') : existing.progress_note;
      }
      const newPrimary =
        existing.primary_asset_id
        ?? this.assets.findPrimaryImageAssetId(linkedMap, input.reply.items.map(it => it.assetId));
      const nextUnread = isOwner ? 0 : 1;

      this.db.run(
        `UPDATE feedback
         SET status = ?, progress_note = ?, primary_asset_id = ?, unread_by_reporter = ?, updated_at = ?
         WHERE id = ?`,
        [nextStatus, nextProgress, newPrimary, nextUnread, now, existing.id],
      );
      recordEvent({
        eventType: 'feedback.replied', appId: existing.app_id, threadId: existing.id, createdAt: now,
        payload: {
          messageId: msgId, role: 'reporter', author, status: nextStatus, kind,
          bodyPreview: summarizeText(input.reply.body), evidenceCount: input.reply.items.length,
        },
      });

      const updated = this.db.query<FeedbackRow, [string]>('SELECT * FROM feedback WHERE id = ?').get(existing.id);
      return updated ? mapRowToReporterDetail(this.db, this.assets, updated, input.reporterKey) : null;
    });
  }

  addAdminReply(threadId: string, reply: AdminReply): AdminReplyResult | null {
    if (!SAFE_ID_RE.test(threadId)) return null;
    return this.events.runInTransaction((recordEvent): AdminReplyResult | null => {
      const existing = this.db.query<FeedbackRow, [string]>('SELECT * FROM feedback WHERE id = ?').get(threadId);
      if (!existing || existing.inquiry_key) return null;
      // Reporter IDs cannot contain a colon.
      const clientMessageId = reply.idempotencyKey ? `admin:${reply.idempotencyKey}` : undefined;
      const prior = this.messageIdForKey(threadId, clientMessageId);
      if (prior) return { ...mapRowToDetail(this.db, this.assets, existing), messageId: prior, replayed: true };
      this.checkLatestMessage(existing, reply);

      const curStatus = parseFeedbackStatus(existing.status);
      if (reply.plan) cancelFollowUp(this.db, threadId);
      const offer = finishPlatform(this.db, existing, reply.status);
      if (offer && curStatus === 'needs_info' && existing.resolution_note === reply.body) {
        const detail = mapRowToDetail(this.db, this.assets, existing);
        const messageId = detail.messages?.findLast(m => m.replyAction === 'request_public')?.id;
        return { ...detail, messageId, replayed: true };
      }
      const nextStatus = offer ? 'needs_info' : reply.status ?? curStatus;
      assertTransition(curStatus, nextStatus, reply.reopen);

      const now = new Date().toISOString();
      const messageId = generateMessageId();
      const action = offer || reply.plan ? 'request_public' : reply.confirmResolution ? 'confirm_resolution' : null;
      this.db.run(
        `INSERT INTO feedback_messages (id, thread_id, role, author, body, quick_replies_json, reply_action, client_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          messageId, existing.id, reply.role, reply.author, offer ? reply.body + '\n\n' + offer : reply.body,
          !action && reply.quickReplies.length ? JSON.stringify(reply.quickReplies) : null, action,
          clientMessageId ?? null, now,
        ],
      );
      if (reply.items?.length) {
        this.assets.assertAndLinkAssets(reply.items.flatMap(it => it.assetId ?? []), existing.app_id, null, existing.id);
        this.insertEvidences(existing.id, messageId, reply.items, existing.route, existing.page_title, now);
      }

      if (reply.plan) {
        this.db.run('INSERT INTO app_deliveries (thread_id,data) VALUES (?,?)',
          [threadId, JSON.stringify({ ...reply.plan, state: 'offered' })]);
      }
      const nextProgressNote =
        offer ?? (reply.progressNote !== undefined
          ? reply.progressNote
          : (isClosedFeedbackStatus(nextStatus) ? null : existing.progress_note));
      this.db.run(
        `UPDATE feedback
         SET status = ?, progress_note = ?, resolution_note = ?, resolved_commit = ?, release_note_id = ?,
             unread_by_reporter = 1, updated_at = ?
         WHERE id = ?`,
        [
          nextStatus,
          nextProgressNote,
          reply.resolutionNote !== undefined ? reply.resolutionNote : existing.resolution_note,
          reply.resolvedCommit !== undefined ? reply.resolvedCommit : existing.resolved_commit,
          reply.releaseNoteId !== undefined ? reply.releaseNoteId : existing.release_note_id,
          now, existing.id,
        ],
      );
      recordEvent({
        eventType: 'feedback.replied', appId: existing.app_id, threadId: existing.id, createdAt: now,
        payload: { role: reply.role, author: reply.author, status: nextStatus, kind: rowKind(existing), bodyPreview: summarizeText(reply.body) },
      });

      const updated = this.db.query<FeedbackRow, [string]>('SELECT * FROM feedback WHERE id = ?').get(existing.id);
      return updated ? { ...mapRowToDetail(this.db, this.assets, updated), messageId, replayed: false } : null;
    });
  }

  updateFeedback(id: string, patch: UpdateFeedbackPatch): FeedbackDetailRecord | null {
    if (!SAFE_ID_RE.test(id)) return null;
    return this.events.runInTransaction((recordEvent): FeedbackDetailRecord | null => {
      const existing = this.db.query<FeedbackRow, [string]>('SELECT * FROM feedback WHERE id = ?').get(id);
      if (!existing || existing.inquiry_key) return null;

      this.checkLatestMessage(existing, patch);
      const currentStatus = parseFeedbackStatus(existing.status);
      if (patch.followUp) stageFollowUp(this.db, existing, patch.followUp);
      if (patch.kind === 'requirement') cancelFollowUp(this.db, id);
      const offer = finishPlatform(this.db, existing, patch.status);
      const nextStatus = offer ? 'needs_info' : patch.status ?? currentStatus;
      assertTransition(currentStatus, nextStatus, patch.reopen);

      const updatedAt = new Date().toISOString();
      if (offer && currentStatus !== 'needs_info') {
        this.db.run(`INSERT INTO feedback_messages (id,thread_id,role,author,body,reply_action,created_at)
          VALUES (?,?,'agent',?,?,?,?)`,[generateMessageId(),id,defaultAuthors.workspace,[patch.resolutionNote,offer].filter(Boolean).join('\n\n'),'request_public',updatedAt]);
      }
      const previousKind = rowKind(existing);
      const nextKind = patch.kind ?? previousKind;
      const kindChanged = nextKind !== previousKind;
      const nextResolutionNote = patch.resolutionNote !== undefined ? patch.resolutionNote : existing.resolution_note;
      const nextResolvedCommit = patch.resolvedCommit !== undefined ? patch.resolvedCommit : existing.resolved_commit;
      const nextProgressNote =
        offer ?? (patch.progressNote !== undefined
          ? patch.progressNote
          : kindChanged && nextKind === 'requirement'
            ? reporterNote('requirementSaved')
            : (isClosedFeedbackStatus(nextStatus) ? null : existing.progress_note));
      const nextReleaseNoteId = patch.releaseNoteId !== undefined ? patch.releaseNoteId : existing.release_note_id;
      // Curation fields are admin-only metadata: they refresh digest_updated_at, not reporter-facing activity.
      const curationTouched =
        patch.topic !== undefined || patch.priority !== undefined || patch.aiSummary !== undefined || patch.relatedIds !== undefined;
      const nextTopic = patch.topic !== undefined ? patch.topic : existing.topic;
      const nextPriority = patch.priority !== undefined ? patch.priority : existing.priority;
      const nextAiSummary = patch.aiSummary !== undefined ? patch.aiSummary : existing.ai_summary;
      const nextRelatedJson = patch.relatedIds !== undefined
        ? (patch.relatedIds ? JSON.stringify(patch.relatedIds) : null)
        : existing.related_ids_json;
      const nextDigestUpdatedAt = patch.digestUpdatedAt !== undefined
        ? patch.digestUpdatedAt
        : curationTouched ? updatedAt : existing.digest_updated_at;
      const markUnread = kindChanged || nextStatus !== currentStatus || nextProgressNote !== existing.progress_note;
      const activityChanged =
        markUnread
        || nextResolutionNote !== existing.resolution_note
        || nextResolvedCommit !== existing.resolved_commit
        || nextReleaseNoteId !== existing.release_note_id;
      if (!activityChanged && !curationTouched && patch.digestUpdatedAt === undefined) {
        return mapRowToDetail(this.db, this.assets, existing);
      }
      if (kindChanged) {
        this.db.run(
          `INSERT INTO feedback_messages (id, thread_id, role, author, body, quick_replies_json, client_message_id, created_at)
           VALUES (?, ?, 'system', ?, ?, NULL, NULL, ?)`,
          [generateMessageId(), existing.id, defaultAuthors.system, KIND_CHANGE_MESSAGES[nextKind], updatedAt],
        );
      }
      this.db.run(
        `UPDATE feedback
         SET status = ?, resolution_note = ?, resolved_commit = ?, release_note_id = ?, progress_note = ?,
             kind = ?, topic = ?, priority = ?, ai_summary = ?, related_ids_json = ?, digest_updated_at = ?,
             unread_by_reporter = CASE WHEN ? = 1 THEN 1 ELSE unread_by_reporter END,
             updated_at = ?
         WHERE id = ?`,
        [
          nextStatus, nextResolutionNote, nextResolvedCommit, nextReleaseNoteId, nextProgressNote,
          nextKind, nextTopic, nextPriority, nextAiSummary, nextRelatedJson, nextDigestUpdatedAt,
          markUnread ? 1 : 0, activityChanged ? updatedAt : existing.updated_at, id,
        ],
      );
      recordEvent({
        eventType: 'feedback.updated', appId: existing.app_id, threadId: existing.id, createdAt: updatedAt,
        payload: {
          fromStatus: currentStatus, status: nextStatus, progressNote: nextProgressNote,
          resolutionNote: nextResolutionNote, resolvedCommit: nextResolvedCommit, releaseNoteId: nextReleaseNoteId,
          kind: nextKind, ...(kindChanged ? { previousKind } : {}),
        },
      });
      const updated = this.db.query<FeedbackRow, [string]>('SELECT * FROM feedback WHERE id = ?').get(id);
      return updated ? mapRowToDetail(this.db, this.assets, updated) : null;
    });
  }
}
