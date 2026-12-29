import type { Database } from 'bun:sqlite';

export type InboxEventType = 'feedback.created' | 'feedback.replied' | 'feedback.updated' | 'feedback.deleted';

export interface InboxEventRecord {
  readonly id: number;
  readonly eventType: InboxEventType;
  readonly appId: string;
  readonly threadId: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface RecordEventInput {
  readonly eventType: InboxEventType;
  readonly appId: string;
  readonly threadId: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt?: string;
}

export interface ListEventsOptions {
  readonly appId?: string;
  readonly limit?: number;
}

interface EventRow {
  id: number;
  event_type: string;
  app_id: string;
  thread_id: string;
  payload_json: string;
  created_at: string;
}

export const DEFAULT_KEEP_MAX_EVENTS = 5000;
const AUTO_PRUNE_EVERY = 500;
const VALID_EVENT_TYPES = new Set<string>(['feedback.created', 'feedback.replied', 'feedback.updated', 'feedback.deleted']);

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function rowToEvent(row: EventRow): InboxEventRecord {
  const eventType: InboxEventType = VALID_EVENT_TYPES.has(row.event_type)
    ? (row.event_type as InboxEventType)
    : 'feedback.updated';
  return {
    id: row.id,
    eventType,
    appId: row.app_id,
    threadId: row.thread_id,
    payload: parsePayload(row.payload_json),
    createdAt: row.created_at,
  };
}

export class EventRepo {
  private readonly listeners = new Map<(ev: InboxEventRecord) => void, (() => void) | undefined>();
  private readonly txFrames: InboxEventRecord[][] = [];

  constructor(private readonly db: Database) {}

  initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        app_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_app_id ON events (app_id, id ASC);
    `);
  }

  /**
   * Inserts an event row inside the caller's active SQLite transaction.
   * Does NOT notify in-memory subscribers — callers must invoke `publish(ev)`
   * only AFTER the transaction commits, or use `runInTransaction`.
   */
  recordEvent(input: RecordEventInput): InboxEventRecord {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const row = this.db.query<EventRow, [string, string, string, string, string]>(
      `INSERT INTO events (event_type, app_id, thread_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)
       RETURNING id, event_type, app_id, thread_id, payload_json, created_at`,
    ).get(
      input.eventType,
      input.appId,
      input.threadId,
      JSON.stringify(input.payload),
      createdAt,
    );
    if (!row) {
      throw new Error(`Failed to record event ${input.eventType} for thread ${input.threadId}`);
    }
    const record = rowToEvent(row);
    if (record.id % AUTO_PRUNE_EVERY === 0) {
      this.pruneOldEvents(DEFAULT_KEEP_MAX_EVENTS);
    }
    return record;
  }

  /**
   * Runs `fn` inside a SQLite transaction and publishes all recorded events
   * to in-memory subscribers ONLY AFTER the transaction commits.
   */
  runInTransaction<T>(fn: (record: (input: RecordEventInput) => InboxEventRecord) => T): T {
    if (this.txFrames.length === 0 && this.db.inTransaction) {
      throw new Error(
        'EventRepo.runInTransaction cannot run inside an external raw SQLite transaction; use EventRepo.runInTransaction as the outer transaction',
      );
    }
    const frame: InboxEventRecord[] = [];
    this.txFrames.push(frame);
    let committed = false;
    try {
      const result = this.db.transaction(() => {
        frame.length = 0;
        return fn((input) => {
          const ev = this.recordEvent(input);
          const activeFrame = this.txFrames[this.txFrames.length - 1] ?? frame;
          activeFrame.push(ev);
          return ev;
        });
      })();
      committed = true;
      return result;
    } finally {
      this.txFrames.pop();
      if (committed) {
        if (this.txFrames.length > 0) {
          this.txFrames[this.txFrames.length - 1]!.push(...frame);
        } else if (!this.db.inTransaction) {
          for (const ev of frame) {
            this.publish(ev);
          }
        }
      }
    }
  }

  publish(event: InboxEventRecord): void {
    for (const listener of [...this.listeners.keys()]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so other listeners and writers stay unaffected
      }
    }
  }

  listEventsSince(sinceId: number, options: ListEventsOptions = {}): InboxEventRecord[] {
    const cursor = Number.isFinite(sinceId) ? Math.max(0, Math.trunc(sinceId)) : 0;
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100)));
    if (options.appId) {
      const rows = this.db.query<EventRow, [string, number, number]>(
        `SELECT id, event_type, app_id, thread_id, payload_json, created_at
         FROM events
         WHERE app_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).all(options.appId, cursor, limit);
      return rows.map(rowToEvent);
    }
    const rows = this.db.query<EventRow, [number, number]>(
      `SELECT id, event_type, app_id, thread_id, payload_json, created_at
       FROM events
       WHERE id > ?
       ORDER BY id ASC
       LIMIT ?`,
    ).all(cursor, limit);
    return rows.map(rowToEvent);
  }

  /** `onClose` runs when the store closes, so that a client reconnects to the one that replaces it. */
  subscribe(listener: (ev: InboxEventRecord) => void, onClose?: () => void): () => void {
    this.listeners.set(listener, onClose);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  clearSubscribers(): void {
    for (const onClose of [...this.listeners.values()]) onClose?.();
    this.listeners.clear();
  }

  pruneOldEvents(keepMax = DEFAULT_KEEP_MAX_EVENTS): number {
    const keep = Math.max(0, Math.trunc(keepMax));
    if (keep === 0) {
      return this.db.run('DELETE FROM events').changes;
    }
    return this.db.run(
      `DELETE FROM events
       WHERE id <= (
         SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?
       )`,
      [keep],
    ).changes;
  }
}
