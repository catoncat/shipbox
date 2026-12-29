import type { Context, Hono } from 'hono';
import { BoundaryValidationError, parseAppId } from '../../core/src/validation';
import type { InboxBackup, InboxBackups } from './backup';
import type { InboxStore, Person } from './db';
import { MAX_ADMIN_BODY_BYTES, parseJsonObject } from './http-helpers';
import { version } from '../package.json';

const MAX_KEEP_DAYS = 3650;

function parseKeepDays(raw: unknown): number | null {
  if (raw === null) return null;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_KEEP_DAYS) {
    throw new BoundaryValidationError('invalid_keep_days', `keepDays must be null or an integer between 1 and ${MAX_KEEP_DAYS}`);
  }
  return days;
}

/** Backups, how long feedback stays, and the data of one person. The admin token is checked for all of /v1/admin. */
export function mountDataRoutes(app: Hono, store: InboxStore, backups: InboxBackups, restore: (name: string) => InboxBackup): void {
  const status = () => ({ ok: true, keepDays: store.keepDays, backups: backups.list(), backupError: backups.error });

  app.get('/v1/admin/data', c => {
    const days = c.req.query('keepDays');
    return c.json({ ...status(), ...(days ? { expired: store.listExpired(parseKeepDays(days)!).length } : {}) });
  });

  app.patch('/v1/admin/data', async c => {
    const { keepDays } = await parseJsonObject(c, MAX_ADMIN_BODY_BYTES);
    store.keepDays = parseKeepDays(keepDays);
    return c.json(status());
  });

  app.post('/v1/admin/data/backups', c => {
    const backup = backups.create(version);
    backups.prune();
    backups.error = null;
    return c.json({ ok: true, backup }, 201);
  });

  app.post('/v1/admin/data/backups/:name/restore', c => c.json({ ok: true, saved: restore(c.req.param('name')) }));

  const person = (c: Context): Person => {
    const { feedback, appId, user } = c.req.query();
    if (!feedback && !(appId && user)) throw new BoundaryValidationError('invalid_person', 'Give feedback, or appId and user');
    const found = store.findPerson(feedback ? { feedbackId: feedback } : { appId: parseAppId(appId), user: user! });
    if (!found) throw new BoundaryValidationError('person_not_found', 'No feedback from this person', 404);
    return found;
  };

  app.get('/v1/admin/person', c => {
    const { appId, name, reporterKey, threadIds } = person(c);
    return c.json({ ok: true, person: { appId, name, anonymous: !reporterKey, feedback: threadIds.length } });
  });

  app.get('/v1/admin/person/export', async c => {
    const { appId, name, threadIds } = person(c);
    const feedback = threadIds.flatMap(id => store.getFeedback(id) ?? []);
    const files: Record<string, Uint8Array | string> = {};
    for (const item of feedback) {
      const shot = item.screenshotExt && store.getScreenshot(item.id);
      if (shot) files[`files/${item.id}.${shot.ext}`] = shot.bytes;
      for (const { asset } of item.messages?.flatMap(message => message.evidences) ?? []) {
        const stored = asset && store.getAssetBinary(asset.id);
        if (stored) files[`files/${asset.id}.${asset.ext}`] = stored.bytes;
      }
    }
    files['feedback.json'] = JSON.stringify({ appId, name, exportedAt: new Date().toISOString(), feedback }, null, 2);
    const archive = await new Bun.Archive(files, { compress: 'gzip' }).bytes();
    return new Response(archive, { headers: {
      'Content-Type': 'application/gzip', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="feedback-${appId}-${threadIds[0]}.tar.gz"`,
    } });
  });

  app.delete('/v1/admin/person', c => {
    const found = person(c);
    const files = store.deletePerson(found, backups);
    return c.json({ ok: true, deleted: { feedback: found.threadIds.length, files } });
  });
}
