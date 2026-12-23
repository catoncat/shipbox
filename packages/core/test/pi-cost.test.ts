import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aggregateCosts, createDefaultGlobalConfig, readReleaseNotes, scanPi, upsertReleaseNote } from '../src/index';

function piSession(sessionsDir: string): void {
  const dir = path.join(sessionsDir, '--work-pi-demo--');
  mkdirSync(dir, { recursive: true });
  const rows = [
    { type: 'session', version: 3, id: 'pi-session-1', timestamp: '2026-12-18T03:18:16.000Z', cwd: '/work/pi-demo' },
    { type: 'model_change', timestamp: '2026-12-18T03:18:17.000Z', provider: 'example', modelId: 'sample-model' },
    {
      type: 'message',
      id: 'record-1',
      timestamp: '2026-12-18T03:18:20.000Z',
      message: {
        role: 'user',
        content: 'Build the demo',
      },
    },
    {
      type: 'message',
      id: 'record-2',
      timestamp: '2026-12-18T03:18:25.000Z',
      message: {
        role: 'assistant',
        model: 'example/sample-model',
        content: [{ type: 'text', text: 'Done' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        stopReason: 'stop',
      },
    },
  ];
  writeFileSync(path.join(dir, '2026-12-18T03-18-16-000Z_pi-session-1.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
}

test('Pi sessions are scanned and priced with the configured model rule', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'shipbox-pi-'));
  try {
    piSession(root);
    const baseConfig = createDefaultGlobalConfig();
    const config = {
      ...baseConfig,
      models: [...baseConfig.models, {
        match: 'sample-model',
        label: 'Sample Model',
        inputUsdPer1m: 0.3,
        cacheReadUsdPer1m: 0.006,
        cacheWriteUsdPer1m: 0,
        outputUsdPer1m: 1.2,
      }],
    };
    const scan = await scanPi({ sessionsDir: root });
    expect(scan.sessions.map(s => [s.sessionId, s.title, s.workspacePaths])).toEqual([
      ['pi-session-1', 'Build the demo', ['/work/pi-demo']],
    ]);
    const filtered = await scanPi({ sessionsDir: root, sessionIds: ['pi-session-1'] });
    expect(filtered.sessions.map(s => s.sessionId)).toEqual(['pi-session-1']);
    const empty = await scanPi({ sessionsDir: root, sessionIds: ['other-session'] });
    expect(empty.sessions).toEqual([]);
    const report = await aggregateCosts({
      config,
      agents: ['pi'],
      sessionIds: ['pi-session-1'],
      adapters: { pi: { sessionsDir: root } },
    });
    expect(report.releaseNoteCost.costDetail.claimedSessions?.length).toBe(1);
    expect(report.releaseNoteCost.costDetail.agents).toEqual(['pi']);
    expect(report.releaseNoteCost.costCny).toBe(2.13);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release notes round-trip the work order id without exposing it publicly', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-note-'));
  try {
    const result = await upsertReleaseNote(dir, {
      date: '2026-12-18',
      time: '12:10',
      slug: 'pi-work-order',
      title: 'Pi work order link',
      items: ['Record work order identity'],
      workOrderId: 'wo_fb_example',
      watermarkIso: '2026-12-18T04:10:00.000Z',
    });
    expect(result.entry.workOrderId).toBe('wo_fb_example');
    const manifest = await readReleaseNotes(dir);
    expect(manifest.notes[0]?.workOrderId).toBe('wo_fb_example');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
