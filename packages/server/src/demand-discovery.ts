import type { Database } from 'bun:sqlite';
import type { DemandTopic, FeedbackContext } from '../../core/src/types';
import type { FeedbackRow } from './db-thread-mappers';

type Row = Pick<
  FeedbackRow,
  'id' | 'app_id' | 'title' | 'route' | 'message' | 'topic' | 'context_json' | 'reporter_key' | 'status' | 'source'
> & { appTopic: string | null; state: string | null };

function normalizeRouteTopic(route: string | null | undefined): string | null {
  const clean = (route ?? '').trim().split(/[?#]/)[0]?.replace(/\/+$/, '') ?? '';
  if (!clean) return null;
  const first = clean.replace(/^\/+/, '').split('/')[0]?.trim();
  if (!first) return '首页';
  return `页面 /${first}`;
}

/**
 * Domain-neutral demand discovery across any Shipbox product.
 * Groups by explicit topic -> personal app topic -> normalized route path (zero vertical-specific regexes).
 */
export function groupDemand(rows: Iterable<Row>, limit: number): DemandTopic[] {
  const groups = new Map<
    string,
    {
      result: DemandTopic;
      people: Set<string>;
      shops: Set<string>;
      roles: Set<string>;
    }
  >();
  for (const row of rows) {
    if (!row.reporter_key?.startsWith('sub:') || row.status === 'wontfix') continue;
    const ctx: FeedbackContext | null = JSON.parse(row.context_json ?? 'null');
    if (!['user', 'delegated'].includes(row.source)) continue;
    const text = row.message.slice(0, 1800).replace(/\s+/g, ' ');
    // Relayed reports without a separate verified identity are not an independent vote.
    if (/^(?:代为反馈|代同事反馈|.{1,8}反馈说[，,:：])/.test(text)) continue;

    const topic = row.topic?.trim() || normalizeRouteTopic(row.route) || row.appTopic?.trim();
    if (!topic) continue;

    const role = ctx?.role?.split('·')[0]?.trim();
    const shop = ctx?.shop?.trim() || ctx?.extra?.businessShop;
    const key = JSON.stringify([row.app_id, topic]);
    let group = groups.get(key);
    if (!group) {
      group = {
        result: {
          appId: row.app_id,
          topic,
          stage: 'watch',
          people: 0,
          shops: 0,
          roles: 0,
          threads: 0,
          created: 0,
          examples: [],
        },
        people: new Set(),
        shops: new Set(),
        roles: new Set(),
      };
      groups.set(key, group);
    }
    const { result, people, shops, roles } = group;
    if (!people.has(row.reporter_key) && result.examples.length < 5) result.examples.push(row.id);
    people.add(row.reporter_key);
    if (typeof shop === 'string' && shop && !/^(all|全部门店|所有门店|全部)$/i.test(shop)) shops.add(shop);
    if (role) roles.add(role);
    result.threads += 1;
    if (row.state === 'created') result.created += 1;
  }

  const results: DemandTopic[] = [];
  for (const { result, people, shops, roles } of groups.values()) {
    if (people.size < 2) continue;
    Object.assign(result, { people: people.size, shops: shops.size, roles: roles.size });
    if (people.size >= 3 && (shops.size >= 2 || roles.size >= 2)) result.stage = 'candidate';
    results.push(result);
  }
  return results
    .sort(
      (a, b) =>
        a.stage.localeCompare(b.stage) ||
        b.people - a.people ||
        b.threads - a.threads ||
        a.topic.localeCompare(b.topic),
    )
    .slice(0, limit);
}

export function discoverDemand(db: Database, appId: string | undefined, limit: number) {
  const rows = db
    .query<Row, string[]>(
      `
    SELECT f.id,f.app_id,f.title,f.route,f.message,f.topic,f.context_json,f.reporter_key,f.status,f.source,
      json_extract(d.data,'$.topic') AS appTopic,json_extract(d.data,'$.state') AS state
    FROM feedback f LEFT JOIN app_deliveries d ON d.thread_id=f.id
    WHERE f.created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days')
      AND f.reporter_key LIKE 'sub:%' ${appId ? 'AND f.app_id=?' : ''}
    ORDER BY f.created_at DESC,f.id
  `,
    )
    .iterate(...(appId ? [appId] : []));
  return groupDemand(rows, limit);
}
