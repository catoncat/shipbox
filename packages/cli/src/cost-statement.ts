import { CliUsageError } from './shared';

type Row = Record<string, unknown>;
type Status = 'pending' | 'included' | 'priced';
interface Item {
  appId: string;
  id: string;
  day: string;
  title: string;
  status: Status;
  capCents: number;
  discountBps: number;
  amountCents: number;
  allocated: boolean;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CliUsageError(`Invalid statement: ${message}`);
}

function row(value: unknown, keys?: string[]): Row {
  check(value && typeof value === 'object' && !Array.isArray(value), 'expected an object');
  if (keys) check(Object.keys(value).every(key => keys.includes(key)), `expected fields ${keys.join(', ')}`);
  return value as Row;
}

function list(value: unknown, field: string): unknown[] {
  check(Array.isArray(value) && value.length, `expected non-empty ${field}`);
  return value;
}

function text(value: unknown, field: string): string {
  check(typeof value === 'string' && value && value.trim() === value, `invalid ${field}`);
  return value;
}

function integer(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max, `invalid ${field}`);
  return value;
}

function validDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
}

function timestamp(value: unknown): number {
  const iso = text(value, 'claim timestamp');
  check(validDay(iso.slice(0, 10)) && /^.{10}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?Z$/.test(iso), 'expected UTC timestamp');
  return Date.parse(iso);
}

const key = (appId: string, id: string) => JSON.stringify([appId, id]);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function parseItem(value: unknown): Item {
  const entry = row(value, ['appId', 'id', 'day', 'title', 'status', 'capCents', 'discountBps']);
  const day = text(entry.day, 'day');
  check(validDay(day), 'invalid day');
  const status = entry.status === undefined ? 'pending' : entry.status;
  check(status === 'pending' || status === 'included' || status === 'priced', 'invalid status');
  check(status === 'priced' || !('capCents' in entry || 'discountBps' in entry), 'terms require priced status');
  return {
    appId: text(entry.appId, 'appId'), id: text(entry.id, 'item id'), title: text(entry.title, 'title'), day, status,
    capCents: 'capCents' in entry ? integer(entry.capCents, 'capCents') : Number.MAX_SAFE_INTEGER,
    discountBps: 'discountBps' in entry ? integer(entry.discountBps, 'discountBps', 10000) : 0,
    amountCents: 0, allocated: false,
  };
}

function readUsage(source: Row) {
  if (!('report' in source)) {
    return { amount: integer(source.amountCents, 'amountCents'), claims: source.claimedSessions, uncertain: false };
  }
  check(!('amountCents' in source || 'claimedSessions' in source), 'report already includes amount and claims');
  const report = row(source.report);
  const cost = row(report.releaseNoteCost);
  const detail = row(cost.costDetail);
  const total = row(report.total);
  const cny = total.cny;
  check(report.mode === 'project' && typeof cny === 'number' && cny === cost.costCny, 'project cost mismatch');
  const amount = integer(Math.round(cny * 100), 'project cents');
  check(amount / 100 === cny, 'expected project cost to two decimal places');
  const uncertain = typeof report.usdToCny !== 'number' || !Number.isFinite(report.usdToCny) || report.usdToCny <= 0
    || !Number.isSafeInteger(total.turns) || Number(total.turns) <= 0 || total.turns !== detail.turns
    || !Array.isArray(report.unmatchedModels) || report.unmatchedModels.length > 0
    || !Array.isArray(report.warnings) || report.warnings.length > 0;
  return { amount, claims: detail.claimedSessions, uncertain };
}

function allocate(sources: unknown[], items: Map<string, Item>) {
  const ids = new Set<string>();
  const intervals = new Map<string, { start: number; end: number }[]>();
  for (const value of sources) {
    const source = row(value, ['id', 'shares', 'report', 'amountCents', 'claimedSessions']);
    const id = text(source.id, 'source id');
    check(!ids.has(id), 'duplicate source id');
    ids.add(id);
    const { amount, claims, uncertain } = readUsage(source);
    for (const value of list(claims, 'claimedSessions')) {
      const claim = row(value);
      const session = text(claim.sessionId, 'sessionId');
      const start = timestamp(claim.sinceIso);
      const end = timestamp(claim.untilIso);
      check(start <= end, 'reversed session interval');
      const ranges = intervals.get(session) ?? [];
      ranges.push({ start, end });
      intervals.set(session, ranges);
    }

    const apps = new Set<string>();
    let totalBps = 0;
    let remaining = amount;
    const parts = list(source.shares, 'shares').map(value => {
      const share = row(value, ['appId', 'id', 'bps']);
      const app = text(share.appId, 'appId');
      const item = items.get(key(app, text(share.id, 'item id')));
      check(item && !apps.has(app), 'missing item or duplicate app in shares');
      apps.add(app);
      const bps = integer(share.bps, 'bps', 10000);
      check(bps > 0, 'zero share');
      totalBps += bps;
      const product = BigInt(amount) * BigInt(bps);
      const cents = Number(product / 10000n);
      remaining -= cents;
      return { item, cents, remainder: Number(product % 10000n) };
    });
    check(totalBps === 10000, 'shares must total 10000 bps');
    parts.sort((a, b) => b.remainder - a.remainder || compare(a.item.appId, b.item.appId));
    for (const [index, { item, cents }] of parts.entries()) {
      item.allocated = true;
      item.amountCents = integer(item.amountCents + cents + Number(index < remaining), 'item total');
      if (uncertain && item.status === 'priced') item.status = 'pending';
    }
  }
  for (const ranges of intervals.values()) {
    ranges.sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i++) {
      check(ranges[i].start > ranges[i - 1].end, 'overlapping session usage');
    }
  }
}

export function buildStatement(input: unknown, appId: string) {
  const data = row(input, ['items', 'sources', 'budgets']);
  const items = new Map<string, Item>();
  for (const value of list(data.items, 'items')) {
    const item = parseItem(value);
    const ref = key(item.appId, item.id);
    check(!items.has(ref), 'duplicate item');
    items.set(ref, item);
  }
  allocate(list(data.sources, 'sources'), items);
  for (const item of items.values()) check(item.allocated, 'item without usage');

  const budgets = new Map<string, number>();
  const limits = 'budgets' in data ? data.budgets : [];
  check(Array.isArray(limits), 'invalid budgets');
  for (const value of limits) {
    const budget = row(value, ['appId', 'month', 'limitCents']);
    const month = text(budget.month, 'month');
    const ref = key(text(budget.appId, 'appId'), month);
    check(validDay(`${month}-01`) && !budgets.has(ref), 'invalid or duplicate monthly budget');
    budgets.set(ref, integer(budget.limitCents, 'limitCents'));
  }

  const selected = [...items.values()].filter(item => item.appId === appId);
  check(selected.length, 'unknown app');
  selected.sort((a, b) => compare(a.day, b.day) || compare(a.id, b.id));
  const statement = selected.map(({ id, day, title, amountCents, status, discountBps, capCents }) => {
    let payableCents: number | null = status === 'included' ? 0 : null;
    if (status === 'priced') {
      const discounted = (BigInt(amountCents) * BigInt(10000 - discountBps) + 5000n) / 10000n;
      const due = Math.min(capCents, Number(discounted));
      const ref = key(appId, day.slice(0, 7));
      const left = budgets.get(ref);
      if (left !== undefined && due > left) status = 'pending';
      else {
        payableCents = due;
        if (left !== undefined) budgets.set(ref, left - due);
      }
    }
    return { id, day, title, amountCents, status, payableCents };
  });
  return { version: 1, appId, items: statement };
}
