import { expect, test } from 'bun:test';
import { project, seedMultiAgentHome } from './helpers';
import { buildStatement } from '../src/cost-statement';

const day = '2026-12-06';
const item = (appId: string, id: string) => ({ appId, id, day, title: `${appId} ${id}` });
const share = (appId: string, id: string, bps = 10000) => ({ appId, id, bps });
function source(id: string, amountCents: number, shares = [share('a', 'feature')]) {
  const time = `${day}T01:00:00.000Z`;
  return { id, amountCents, claimedSessions: [{ sessionId: `private-${id}`, sinceIso: time, untilIso: time }], shares };
}

test('statement publishes only the requested app and conserves shared cents on replay', async () => {
  using ctx = project();
  const input = {
    sources: [source('internal', 510742, [share('a', 'one', 8000), share('b', 'two', 2000)]),
      source('own-a', 81675, [share('a', 'extra')]), source('own-b', 388919, [share('b', 'extra')])],
    items: [item('a', 'one'), item('b', 'two'), item('a', 'extra'), item('b', 'extra')],
  };
  await Bun.write(`${ctx.repoDir}/private.json`, JSON.stringify(input));
  const args = ['cost', 'statement', '--input', 'private.json', '--app'];
  const pending = (id: string, title: string, amountCents: number) => ({ id, day, title, amountCents, status: 'pending', payableCents: null });
  const a = await ctx.json([...args, 'a']);
  expect(a).toEqual({ version: 1, appId: 'a', items: [pending('extra', 'a extra', 81675), pending('one', 'a one', 408594)] });
  expect(await ctx.json([...args, 'b'])).toEqual({ version: 1, appId: 'b', items: [pending('extra', 'b extra', 388919), pending('two', 'b two', 102148)] });
  expect(await ctx.json([...args, 'a'])).toEqual(a);
  expect((await ctx.run([...args, 'a', '--app', 'b', '--json'], { code: 1 })).stdout).toBe('');
  expect((await ctx.run([...args, 'missing', '--json'], { code: 1 })).stdout).toBe('');
});

test('one cap across releases, separate customer terms and monthly limits after discounts', () => {
  const priced = { status: 'priced' };
  const input = {
    sources: [source('release1', 20000), source('release2', 40000, [share('b', 'feature', 5000), share('a', 'feature', 5000)]),
      ...['gift', 'later', 'next'].map(id => source(id, 501, [share('a', id)]))],
    items: [{ ...item('a', 'feature'), ...priced, capCents: 15000 },
      { ...item('b', 'feature'), ...priced, discountBps: 2500 }, { ...item('a', 'gift'), status: 'included' },
      { ...item('a', 'later'), ...priced }, { ...item('a', 'next'), ...priced, day: '2027-01-01' }],
    budgets: [{ appId: 'a', month: '2026-12', limitCents: 15000 }],
  };
  expect(buildStatement(input, 'a').items.map(i => [i.amountCents, i.status, i.payableCents])).toEqual([
    [40000, 'priced', 15000], [501, 'included', 0], [501, 'pending', null], [501, 'priced', 501],
  ]);
  expect(buildStatement(input, 'b').items[0].payableCents).toBe(15000);
});

test('project report uses current cost and rejects overlapping claims even across different source formats', async () => {
  using ctx = project();
  seedMultiAgentHome(ctx.homeDir, ctx.repoDir);
  const report = await ctx.json(['cost', 'project', '--match', ctx.repoDir, '--agent', 'claude']);
  const imported = { id: 'report', report, shares: [share('a', 'feature')] };
  const items = [item('a', 'feature')];
  expect(report.total.cny).toBeGreaterThan(0);
  expect(buildStatement({ sources: [imported], items }, 'a').items[0].amountCents).toBe(Math.round(report.total.cny * 100));
  const copy = { ...source('other', 1), claimedSessions: report.releaseNoteCost.costDetail.claimedSessions };
  expect(() => buildStatement({ sources: [imported, copy], items }, 'a')).toThrow(/overlap/);
  const priced = [{ ...items[0], status: 'priced' }];
  expect(buildStatement({ sources: [imported], items: priced }, 'a').items[0].status).toBe('priced');
  report.unmatchedModels.push('unknown');
  expect(buildStatement({ sources: [imported], items: priced }, 'a').items[0].payableCents).toBeNull();
  report.total.cny++;
  expect(() => buildStatement({ sources: [imported], items }, 'a')).toThrow();
});

test('ties are stable and malformed or duplicate entries cannot produce a partial bill', () => {
  const split = source('share', 1, [share('b', 'feature', 5000), share('a', 'feature', 5000)]);
  const items = [item('a', 'feature'), item('b', 'feature')];
  expect(buildStatement({ sources: [split], items }, 'a').items[0].amountCents).toBe(1);
  split.shares.reverse();
  expect(buildStatement({ sources: [split], items }, 'b').items[0].amountCents).toBe(0);
  for (const sources of [[split, split], [{ ...split, amountCents: 1.5 }], [{ ...split, claimedSessions: [] }],
    [{ ...split, shares: [split.shares[0]] }], [{ ...split, shares: [split.shares[0], split.shares[0]] }]]) {
    expect(() => buildStatement({ sources, items }, 'a')).toThrow();
  }
  for (const bad of [items[0], { ...items[1], day: '2026-02-30' }, { ...items[1], status: 'paid' },
    { ...items[1], status: 'priced', capCent: 10 }]) {
    expect(() => buildStatement({ sources: [split], items: [items[0], bad] }, 'a')).toThrow();
  }
});

test('closed claim intervals may be disjoint in one session and the discount rounds once per item', () => {
  const first = source('first', 1);
  first.claimedSessions[0].untilIso = `${day}T02:00:00Z`;
  const second = source('second', 1);
  const claim = second.claimedSessions[0];
  claim.sessionId = first.claimedSessions[0].sessionId;
  claim.sinceIso = `${day}T02:00:00.000Z`;
  claim.untilIso = `${day}T03:00:00Z`;
  const items = [{ ...item('a', 'feature'), status: 'priced', discountBps: 5000 }];
  const input = { items, sources: [second, first] };
  expect(() => buildStatement(input, 'a')).toThrow(/overlap/);
  claim.sinceIso = `${day}T02:00:00.001Z`;
  expect(buildStatement(input, 'a').items[0].payableCents).toBe(1);
  second.amountCents = 2;
  expect(buildStatement(input, 'a').items[0].payableCents).toBe(2);
  second.amountCents = Number.MAX_SAFE_INTEGER;
  expect(() => buildStatement(input, 'a')).toThrow(/item total/);
});
