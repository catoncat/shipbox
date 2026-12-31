import { expect, test } from 'bun:test';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { appId, adminToken, openInbox, origin } from '../../server/test/helpers';
import { createInboxAdminClient } from '../src/inbox-client';
import { capturePageVersion, submissionPage } from '../../widget/src/page-version';
import { initGitRepo, silentLogger, TestStore, triagePool } from './worker-fixture';
import { createTestHarness } from './helpers';
import type { DaemonEvent } from '../src/types';

test('marked version survives a page switch, keeps normal sharing and blocks automatic design work only', async () => {
  using store = new TestStore();
  using inbox = openInbox();
  const h = createTestHarness();
  try {
    const homeDir = h.makeTempDir('pages');
    initGitRepo(homeDir);
    const client = createInboxAdminClient(origin, adminToken, ((url: string, init: RequestInit) =>
      inbox.app.request(url, init)) as typeof fetch);
    const events: DaemonEvent[] = [];
    inbox.store.subscribeEvents(e => events.push(e));
    const author = inbox.reporter('staff', { memberOf: ['example'] });
    const manager = inbox.reporter('manager', { viewScope: 'shop', shops: ['example'] });
    const mark = { id: '1', kind: 'text' as const, route: '/visits', pageTitle: 'Visits', ts: '', anchorLabel: '', note: 'Change layout' };
    for (const [state, track] of [['trial', 'B'], ['trial', 'A'], ['default', 'B']] as const) {
      const page = capturePageVersion({ extra: { pageKey: 'visits', pageVersion: '2', pageState: state, secret: 'unused' } });
      const { context, source } = submissionPage({ shop: 'example', extra: { pageState: 'original' } }, [{ ...mark, page }]);
      const post = await inbox.create(mark.note + state + track, { route: source!.route, context }, author);
      expect((await inbox.get('me/feedback/' + post.id + '?appId=' + appId, manager)).status).toBe(200);
      const feedback = await client.getFeedback(post.id);
      expect(feedback?.context?.extra).toEqual({ pageKey: 'visits', pageVersion: '2', pageState: state });
      const result = await runSingleFeedbackTriage({
        event: events.find(e => e.threadId === post.id)!, homeDir, store, logger: silentLogger,
        loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => ({
          mode: 'acp-triage', repoPaths: { [appId]: homeDir },
          triage: { engine: 'agy-acp', autonomousDefault: true, autoRunBugfix: true },
        }),
        inbox: client, triagePool: triagePool(() => ({
          costCny: 0, text: JSON.stringify({ route: 'auto_acp', track, title: 'Layout', reason: 'Improve', acceptance: 'Update layout' }),
        })),
      });
      expect(result.decision.action === 'dispatch').toBe(state === 'default' || track === 'A');
    }
  } finally { h.cleanupAll(); }
});
