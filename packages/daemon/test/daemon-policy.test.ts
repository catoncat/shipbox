import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DAEMON_HTTP_PORT, DEFAULT_DISPATCH_POLICY, DEFAULT_SELF_HEAL_POLICY, DEFAULT_TRIAGE_MODEL,
  DEFAULT_TRIAGE_POLICY, DEFAULT_WORKER_MODELS, loadPolicyModule, resolvePolicyForApp, sanitizeDaemonConfigPatch,
} from '../src/policy';
import {
  buildSkillInjectionPrompt, DEFAULT_SKILLS_BY_ROUTE, discoverInstalledSkills, resolveSkillsForRoute,
} from '../src/skills';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLocalConfig } from '../src/types';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const writeText = (filePath: string, content: string): void => {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
};

describe('shipboxd Phase 1: store migration, skill catalog, and programmable policy', () => {
  test('DaemonStore migrates legacy v0.3 DB non-destructively, preserves omitted fields, and queries open orders & events', () => {
    const dbPath = path.join(harness.makeTempDir('migrate-db'), 'daemon.db');
    const rawDb = new Database(dbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE processed_events (
        event_id INTEGER PRIMARY KEY, event_type TEXT NOT NULL, app_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, outcome TEXT NOT NULL, processed_at TEXT NOT NULL
      );
      CREATE TABLE work_orders (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        track TEXT NOT NULL, worktree_path TEXT, session_ref TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE work_order_threads (
        work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL, PRIMARY KEY (work_order_id, thread_id)
      );
      INSERT INTO work_orders VALUES (
        'wo_legacy', 'shop-web', 'Old checkout bug', 'in_progress', 'A',
        '/tmp/wt-legacy', 'blk:old', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z'
      );
      INSERT INTO work_order_threads VALUES ('wo_legacy', 'fb_legacy');
    `);
    rawDb.close();

    const store = new DaemonStore(dbPath);
    const legacy = store.getWorkOrder('wo_legacy');
    expect(legacy).toMatchObject({
      id: 'wo_legacy', appId: 'shop-web', title: 'Old checkout bug', status: 'in_progress',
      track: 'A', worktreePath: '/tmp/wt-legacy', sessionRef: 'blk:old', threadIds: ['fb_legacy'],
      primaryThreadId: null, triageRoute: null, triageReason: null, triageModel: null,
      triageCostCny: null, triageSummary: null, acpSessionId: null, injectedSkills: [],
      workerSummary: null, workerError: null,
    });

    const enriched = store.upsertWorkOrder({
      id: 'wo_legacy', appId: 'shop-web', title: 'Old checkout bug', status: 'ready_review', track: 'A',
      primaryThreadId: 'fb_legacy', triageRoute: 'auto_acp', triageReason: 'clear repro',
      triageModel: DEFAULT_TRIAGE_MODEL, triageCostCny: 0.18, triageSummary: 'Null guard missing',
      acpSessionId: 'acp-sess-1', accountSlot: 11, workerModel: 'claude-opus-4-6',
      injectedSkills: ['auto-fix', 'unslop'],
      workerSummary: 'Patched null guard and verified tests', workerError: null,
    });
    expect(enriched.status).toBe('ready_review');
    expect(enriched.triageCostCny).toBe(0.18);
    expect([enriched.accountSlot, enriched.workerModel]).toEqual([11, 'claude-opus-4-6']);
    expect(enriched.injectedSkills).toEqual(['auto-fix', 'unslop']);

    const preserved = store.upsertWorkOrder({
      id: 'wo_legacy', appId: 'shop-web', title: 'Old checkout bug (updated)', status: 'verifying', track: 'A',
    });
    expect(preserved.primaryThreadId).toBe('fb_legacy');
    expect(preserved.triageRoute).toBe('auto_acp');
    expect(preserved.triageCostCny).toBe(0.18);
    expect(preserved.acpSessionId).toBe('acp-sess-1');
    expect([preserved.accountSlot, preserved.workerModel]).toEqual([11, 'claude-opus-4-6']);
    expect(preserved.injectedSkills).toEqual(['auto-fix', 'unslop']);
    expect(preserved.workerSummary).toBe('Patched null guard and verified tests');

    const cleared = store.upsertWorkOrder({
      id: 'wo_legacy', appId: 'shop-web', title: 'Old checkout bug (updated)', status: 'needs_human', track: 'A',
      workerSummary: null, triageReason: null, injectedSkills: [],
    });
    expect(cleared.workerSummary).toBeNull();
    expect(cleared.triageReason).toBeNull();
    expect(cleared.injectedSkills).toEqual([]);
    expect(store.findOpenWorkOrderForThread('shop-web', 'fb_legacy')?.status).toBe('needs_human');

    store.upsertWorkOrder({ id: 'wo_done', appId: 'shop-web', title: 'Shipped item', status: 'shipped', track: 'A' });
    store.upsertWorkOrder({ id: 'wo_drop', appId: 'shop-web', title: 'Noise', status: 'dropped', track: 'C' });
    store.upsertWorkOrder({ id: 'wo_other', appId: 'admin-web', title: 'Other app', status: 'ready_review', track: 'B' });
    expect(store.listOpenWorkOrders('shop-web').map(w => w.id)).toEqual(['wo_legacy']);
    expect(store.listOpenWorkOrders().map(w => w.id).sort()).toEqual(['wo_legacy', 'wo_other']);

    store.markEventProcessed({ eventId: 10, eventType: 'feedback.created', appId: 'shop-web', threadId: 'fb_10', outcome: 'acp_started' });
    store.markEventProcessed({ eventId: 12, eventType: 'feedback.replied', appId: 'shop-web', threadId: 'fb_12', outcome: 'replied_user' });
    store.markEventProcessed({ eventId: 11, eventType: 'feedback.updated', appId: 'admin-web', threadId: 'fb_11', outcome: 'shipped' });
    expect(store.listProcessedEvents(2).map(e => e.eventId)).toEqual([12, 11]);
    expect(store.listProcessedEvents(0)).toEqual([]);
    store.close();

    const reopened = new DaemonStore(dbPath);
    expect(reopened.getWorkOrder('wo_legacy')?.triageModel).toBe(DEFAULT_TRIAGE_MODEL);
    expect(reopened.getWorkOrder('missing')).toBeNull();
    reopened.close();
  });

  test('discoverInstalledSkills, resolveSkillsForRoute, and buildSkillInjectionPrompt verify paths and deduplicate', () => {
    const emptyHome = harness.makeTempDir('empty-skills');
    expect(discoverInstalledSkills(emptyHome)).toEqual([]);

    const homeDir = harness.makeTempDir('skills-home');
    const customRoot = path.join(homeDir, 'custom-skills');
    writeText(path.join(customRoot, 'custom-lint', 'SKILL.md'), '---\nname: custom-lint\ndescription: "Concise verified style."\n---\n# Custom\n');
    writeText(path.join(homeDir, '.agents', 'skills', 'unslop', 'SKILL.md'), '---\nname: unslop\ndescription: >\n  Cut AI tells\n  from prose.\n---\n# Unslop\n');
    writeText(path.join(homeDir, '.agents', 'skills', 'fix-root', 'SKILL.md'), '---\ndescription: Fix root causes.\n---\n');
    writeText(path.join(homeDir, '.gemini', 'config', 'skills', 'shared-skill', 'SKILL.md'), '---\ndescription: From gemini.\n---\n');
    writeText(path.join(homeDir, '.agents', 'skills', 'shared-skill', 'SKILL.md'), '---\ndescription: From agents.\n---\n');

    const linkedTarget = path.join(harness.makeTempDir('linked-skill-target'), 'linked-skill');
    writeText(path.join(linkedTarget, 'SKILL.md'), '---\ndescription: Symlinked agent skill.\n---\n');
    mkdirSync(path.join(homeDir, '.agents', 'skills'), { recursive: true });
    symlinkSync(linkedTarget, path.join(homeDir, '.agents', 'skills', 'linked-skill'));

    const catalog = discoverInstalledSkills(homeDir, [customRoot]);
    expect(catalog.map(s => `${s.source}:${s.id}`)).toEqual([
      'custom:custom-lint', 'agents:fix-root', 'agents:linked-skill', 'agents:shared-skill', 'agents:unslop',
    ]);
    expect(catalog.find(s => s.id === 'unslop')?.description).toBe('Cut AI tells from prose.');
    expect(catalog.find(s => s.id === 'shared-skill')?.description).toBe('From agents.');

    // Default route skills are empty by default (Safe & clean KISS defaults)
    expect(resolveSkillsForRoute({ route: 'auto_acp', catalog })).toEqual([]);
    const resolved = resolveSkillsForRoute({
      route: 'auto_acp', policySkills: ['fix-root'], extraRecommended: ['unslop', 'hallucinated-skill', 'linked-skill'], catalog,
    });
    expect(resolved.map(s => s.id)).toEqual(['fix-root', 'unslop', 'linked-skill']);
    expect(resolveSkillsForRoute({ route: 'auto_acp', policySkills: [], catalog })).toEqual([]);

    expect(buildSkillInjectionPrompt([])).toBe('');
    const prompt = buildSkillInjectionPrompt(resolved);
    expect(prompt).not.toContain('hallucinated-skill');
    expect(prompt).toContain(path.join(homeDir, '.agents', 'skills', 'unslop', 'SKILL.md'));
  });

  test('resolvePolicyForApp precedence & clamping, sanitizeDaemonConfigPatch, and loadPolicyModule', async () => {
    const defaults = resolvePolicyForApp({});
    expect(defaults).toEqual({
      appId: null, mode: 'notify', autoWakeRex: false, httpPort: DEFAULT_DAEMON_HTTP_PORT,
      hooksModule: null, policyModule: null, triage: DEFAULT_TRIAGE_POLICY, dispatch: DEFAULT_DISPATCH_POLICY,
      selfHeal: DEFAULT_SELF_HEAL_POLICY,
    });
    expect(defaults.triage).toMatchObject({
      engine: 'heuristic', autoCloseNoise: false, autoReplyNeedsInfo: false, autoRunBugfix: false, autonomousDefault: false,
    });
    expect(defaults.dispatch).toMatchObject({
      runner: 'claude', allowAutoShip: false, maxConcurrentWorkers: 3,
    });

    const cfg: DaemonLocalConfig = {
      mode: 'direct-rex', autoWakeRex: false, httpPort: 5000, policyModule: '/global/policy.ts',
      triage: { model: 'gemini-3.1-pro', maxSessionTurns: 40, promptAppend: 'global hint', autoCloseNoise: true },
      dispatch: { workerModelByTrack: { A: 'track-a-global' }, injectSkillsByRoute: { reply_user: ['unslop'] }, maxConcurrentWorkers: 2 },
      perApp: {
        'shop-web': {
          mode: 'acp-triage', autoWakeRex: true, policyModule: '',
          triage: { maxSessionTurns: 12, autoRunBugfix: false },
          dispatch: { workerModelByTrack: { B: 'track-b-app' }, injectSkillsByRoute: { auto_acp: ['auto-fix'] } },
        },
      },
    };
    const appPolicy = resolvePolicyForApp(cfg, 'shop-web');
    expect(appPolicy.mode).toBe('acp-triage');
    expect(appPolicy.autoWakeRex).toBe(true);
    expect(appPolicy.httpPort).toBe(5000);
    expect(appPolicy.policyModule).toBeNull();
    expect(appPolicy.triage).toMatchObject({
      model: 'gemini-3.1-pro', maxSessionTurns: 12, promptAppend: 'global hint',
      autoCloseNoise: true, autoRunBugfix: false,
    });
    expect(appPolicy.dispatch.workerModelByTrack).toEqual({ A: 'track-a-global', B: 'track-b-app', C: DEFAULT_WORKER_MODELS.C });
    expect(appPolicy.dispatch.injectSkillsByRoute.auto_acp).toEqual(['auto-fix']);
    expect(appPolicy.dispatch.injectSkillsByRoute.reply_user).toEqual(['unslop']);
    expect(appPolicy.dispatch.injectSkillsByRoute.needs_human).toEqual([...DEFAULT_SKILLS_BY_ROUTE.needs_human]);
    expect(appPolicy.dispatch.maxConcurrentWorkers).toBe(2);

    const low = resolvePolicyForApp({ httpPort: 80, triage: { maxSessionTurns: -10 }, dispatch: { maxConcurrentWorkers: 0 } });
    expect([low.httpPort, low.triage.maxSessionTurns, low.dispatch.maxConcurrentWorkers]).toEqual([1024, 1, 1]);
    expect(defaults.dispatch.maxConcurrentWorkers).toBe(3);
    const high = resolvePolicyForApp({ httpPort: 99999, triage: { maxSessionTurns: 999 }, dispatch: { maxConcurrentWorkers: 99 } });
    expect([high.httpPort, high.triage.maxSessionTurns, high.dispatch.maxConcurrentWorkers]).toEqual([65535, 200, 10]);

    expect(sanitizeDaemonConfigPatch(null)).toEqual({});
    expect(sanitizeDaemonConfigPatch(['nope'])).toEqual({});
    const sanitized = sanitizeDaemonConfigPatch({
      mode: 'invalid-mode', autoWakeRex: 'yes', httpPort: 70000, unknownKey: 123,
      repoPaths: { 'shop-web': ' /src/shop-web ', bad: 42, '': '/x' },
      triage: { enabled: false, engine: 'bogus', model: '  ', maxSessionTurns: 0, injectSkills: ['unslop', 9, 'unslop', ' '] },
      dispatch: { defaultTarget: 'rex', workerModelByTrack: { A: 'm-a', Z: 'nope' }, injectSkillsByRoute: { ignore: [], fake: ['x'] }, maxConcurrentWorkers: 20 },
      perApp: { 'shop-web': { mode: 'notify', triage: { autoCloseNoise: true } }, broken: { mode: 'nah' } },
    });
    expect(sanitized).toEqual({
      httpPort: 65535,
      repoPaths: { 'shop-web': '/src/shop-web' },
      triage: { enabled: false, maxSessionTurns: 1, injectSkills: ['unslop'] },
      dispatch: { defaultTarget: 'rex', workerModelByTrack: { A: 'm-a' }, injectSkillsByRoute: { ignore: [] }, maxConcurrentWorkers: 10 },
      perApp: { 'shop-web': { mode: 'notify', triage: { autoCloseNoise: true } } },
    });

    expect(await loadPolicyModule(undefined)).toBeNull();
    expect(await loadPolicyModule('   ')).toBeNull();

    const modDir = harness.makeTempDir('policy-mod');
    writeText(path.join(modDir, 'custom-policy.ts'), `
      export default {
        beforeTriage: ({ event }) => ({ promptAppend: 'app:' + event.appId }),
        afterTriage: ({ verdict }) => ({ ...verdict, route: 'needs_human' }),
        selectSkills: ({ defaultSkills }) => [...defaultSkills, 'extra-skill'],
      };
    `);
    const hooks = await loadPolicyModule('./custom-policy.ts', modDir);
    const sampleEv: DaemonEvent = { id: 1, eventType: 'feedback.created', appId: 'shop-web', threadId: 'fb_1', payload: {}, createdAt: '2026-12-06T00:00:00Z' };
    expect(await hooks?.beforeTriage?.({ event: sampleEv, policy: defaults, openWorkOrders: [], repoRoot: null })).toEqual({ promptAppend: 'app:shop-web' });
    expect(await hooks?.afterTriage?.({ event: sampleEv, policy: defaults, openWorkOrders: [], repoRoot: null, verdict: { route: 'auto_acp', track: 'A', title: 'T', reason: 'R' } })).toMatchObject({ route: 'needs_human' });
    expect(await hooks?.selectSkills?.({ event: sampleEv, route: 'auto_acp', policy: defaults, defaultSkills: ['unslop'], availableSkillIds: ['unslop'] })).toEqual(['unslop', 'extra-skill']);

    await expect(loadPolicyModule('./missing.ts', modDir)).rejects.toThrow(/not accessible/i);
    writeText(path.join(modDir, 'bad.json'), '{}');
    await expect(loadPolicyModule('./bad.json', modDir)).rejects.toThrow(/Unsupported hooks module extension/i);
    writeText(path.join(modDir, 'invalid-hook.ts'), 'export default { beforeTriage: 123 };\n');
    await expect(loadPolicyModule('./invalid-hook.ts', modDir)).rejects.toThrow(/beforeTriage.*function/i);
  });
});
