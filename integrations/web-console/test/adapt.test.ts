import { expect, test } from 'bun:test';
import type { InboxItem } from '@shipbox/daemon/client';
import { toNeed, toOrder } from '../src/adapt';

const item = (more: Partial<InboxItem>) => ({
  workOrderId: 'wo', title: 't', appId: 'app', status: 'needs_human', stage: 'triage', contributors: [], availableActions: [], metrics: {},
  updatedAt: '2026-01-01T00:00:00.000Z', triageReason: null, triageRoute: null, ...more,
}) as unknown as InboxItem;

test('an order that waits says whether a switch or a person holds it', () => {
  const gate = (more: Partial<InboxItem>) => toOrder(item(more)).gate;
  expect(gate({ triageRoute: 'needs_human', triageReason: 'Notify-only mode (no autonomous dispatch)' })).toBe('judge');
  expect(gate({ triageRoute: 'auto_acp', triageReason: 'small and clear' })).toBe('fix');
  // Opening the switch for automatic work would not start this one.
  expect(gate({ triageRoute: 'needs_human', triageReason: 'two rules disagree' })).toBe('owner');
});

test('an order that Shipbox checks by itself does not wait for a person', () => {
  const waiting = { triageRoute: 'needs_human', triageReason: 'two rules disagree' } as const;
  const next = (state: 'scheduled' | 'checking' | 'stopped', action: 'check' | 'start' | null) =>
    toOrder(item({ ...waiting, recovery: { state, action, cause: 'unchecked', attempt: 0, nextAt: null } }));
  expect(next('scheduled', 'check')).toMatchObject({ state: 'queue', gate: undefined });
  expect(next('checking', 'check')).toMatchObject({ state: 'run', gate: undefined });
  expect(next('scheduled', 'start')).toMatchObject({ state: 'queue', gate: undefined });
  expect(next('stopped', null)).toMatchObject({ state: 'held', gate: 'owner' });
});

test('a requirement that nobody has read yet is not ready to start', () => {
  const need = (triageReason: string) => toNeed(item({ status: 'collected', triageReason }));
  expect(need('Triage disabled; parked for human review')).toMatchObject({ state: 'raw', goal: '' });
  expect(need('Export several months at once')).toMatchObject({ state: 'ready', goal: 'Export several months at once' });
  // Both a worker and an automatic check hand over a question this way.
  for (const lead of ['需要先确认：', '需要决定：']) expect(need(lead + 'Which number?')).toMatchObject({ state: 'ask', question: 'Which number?', goal: '' });
});
