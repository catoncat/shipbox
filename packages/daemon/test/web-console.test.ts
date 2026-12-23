import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkOrderIssueCode, WorkOrderStage } from '../src/client';
import type { WorkerLivePhase, WorkOrderDelivery, WorkOrderRecord, WorkOrderRun } from '../src/types';
import { registerWebConsole } from '../src/web-console';
import { workOrderStage } from '../src/work-order-stage';

test('serves only the built files and refuses to be framed', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'web-console-'));
  try {
    const dir = path.join(root, 'web');
    await Bun.write(path.join(dir, 'index.html'), '<p>console</p>');
    writeFileSync(path.join(dir, 'app.js.map'), '{}');
    writeFileSync(path.join(root, 'secret.js'), 'secret');
    const app = new Hono();
    registerWebConsole(app, dir);
    const get = (url: string) => app.request(url);
    expect((await get('/')).headers.get('location')).toBe('/console/');
    expect((await get('/console')).headers.get('location')).toBe('/console/');
    const page = await get('/console/');
    expect(await page.text()).toBe('<p>console</p>');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    for (const url of ['/console/missing.js', '/console/app.js.map', '/console/%2e%2e%2fsecret.js', '/console/..%2Fsecret.js', '/console/x/index.html']) {
      expect([url, (await get(url)).status]).toEqual([url, 404]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an order is shown at the step where it is or where it stopped', () => {
  const run = { runId: 'r2' } as WorkOrderRun, runs = [{ runId: 'r1' } as WorkOrderRun, run];
  const delivery = (status: WorkOrderDelivery['status'], more: Partial<WorkOrderDelivery> = {}) => ({ runId: 'r2', status, ...more }) as WorkOrderDelivery;
  const cases: [WorkOrderStage, Partial<WorkOrderRecord>, WorkerLivePhase | null, WorkOrderIssueCode | null, WorkOrderRun[], WorkOrderDelivery[]][] = [
    ['intake', { status: 'needs_human' }, null, null, [], []],
    ['triage', { status: 'needs_human', triageRoute: 'needs_human' }, null, null, [], []],
    ['work', { status: 'queued' }, null, null, [], []],
    ['work', { status: 'in_progress' }, 'running', null, runs, []],
    ['check', { status: 'in_progress' }, 'running', null, runs, [delivery('checking')]],
    ['merge', { status: 'in_progress' }, 'resolving_conflict', null, runs, []],
    ['work', { status: 'needs_human' }, null, 'quota', runs, []],
    // An earlier run reached the merge. The latest one did not get that far.
    ['work', { status: 'needs_human' }, null, 'failed', runs, [{ ...delivery('merging'), runId: 'r1' }]],
    ['merge', { status: 'needs_human' }, null, 'merge_conflict', runs, [delivery('blocked')]],
    ['check', { status: 'needs_human' }, null, 'failed', runs, [delivery('blocked')]],
    ['deploy', { status: 'needs_human' }, null, 'failed', runs, [delivery('failed', { merged: true })]],
    ['merge', { status: 'ready_review' }, null, null, runs, []],
  ];
  for (const [stage, wo, phase, issue, ran, deliveries] of cases) {
    expect([wo.status, issue, workOrderStage(wo as WorkOrderRecord, phase, issue, ran, deliveries)]).toEqual([wo.status, issue, stage]);
  }
});
