import type { Hono } from 'hono';
import { listDaemonBackups } from './daemon-backup';
import { HttpApiError, readJsonObject } from './http-helpers';
import type { InboxAdminClient } from './inbox-client';

/** The answer of GET /api/data. */
export interface DataStatus {
  /** Days that closed feedback stays after its last change. Null keeps it. */
  readonly keepDays: number | null;
  /** Newest first. */
  readonly backups: readonly { readonly name: string; readonly at: string }[];
  readonly backupError: string | null;
  /** How much closed feedback is older than the `keepDays` in the query. */
  readonly expired?: number;
  /** Backups of the orders and settings on this computer, newest first. */
  readonly orderBackups: readonly { readonly name: string; readonly at: string }[];
}

/** Everything one person sent to one project. */
export interface PersonData {
  readonly appId: string;
  readonly name: string | null;
  /** Nothing tells who sent it, so only this one report is known. */
  readonly anonymous: boolean;
  readonly feedback: number;
}

/** Backups, how long feedback stays and the data of one person belong to the inbox. Only the token to ask for them is here. */
export function registerData(app: Hono, request: NonNullable<InboxAdminClient['request']>, homeDir: string) {
  const ask = async (endpoint: string, init?: RequestInit): Promise<Response> => {
    const res = await request(endpoint, init).catch(() => { throw new HttpApiError(502, 'inbox_unreachable', '无法连接收件箱'); });
    if (res.status === 401 || res.status === 403) throw new HttpApiError(502, 'inbox_refused', '管理密钥不正确');
    // An inbox without these routes answers 404 in plain text.
    if (res.status === 404 && !res.headers.get('content-type')?.includes('json')) throw new HttpApiError(409, 'inbox_outdated', '收件箱版本过旧');
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    for (const name of ['content-type', 'content-disposition']) {
      const value = res.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(res.body, { status: res.status, headers });
  };
  const query = (url: string) => new URL(url).search;

  app.get('/api/data', async c => {
    const res = await ask('/v1/admin/data' + query(c.req.url));
    if (!res.ok) return res;
    return c.json({ ...await res.json() as object, orderBackups: listDaemonBackups(homeDir).map(({ name, at }) => ({ name, at })) });
  });
  app.patch('/api/data', async c => ask('/v1/admin/data', { method: 'PATCH', body: JSON.stringify(await readJsonObject(c, false)) }));
  app.post('/api/data/backups', () => ask('/v1/admin/data/backups', { method: 'POST' }));
  app.post('/api/data/backups/:name/restore', c => ask(`/v1/admin/data/backups/${encodeURIComponent(c.req.param('name'))}/restore`, { method: 'POST' }));
  app.get('/api/person', c => ask('/v1/admin/person' + query(c.req.url)));
  app.get('/api/person/export', c => ask('/v1/admin/person/export' + query(c.req.url)));
  app.delete('/api/person', c => ask('/v1/admin/person' + query(c.req.url), { method: 'DELETE' }));
}
