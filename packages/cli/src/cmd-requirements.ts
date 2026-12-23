import { parseArgs } from 'node:util';
import {
  type FeedbackStatus,
  type FeedbackSummaryItem,
  type RequirementPriority,
  type RequirementsDigestResponse,
  parseAppId,
  parseFeedbackStatus,
} from '@shipbox/core';
import { requireClient } from './cmd-feedback';
import { formatFeedbackListLine } from './feedback-format';
import { CliUsageError, parsePositiveInt, writeJson } from './shared';

export interface RequirementDigestItem extends FeedbackSummaryItem {
  readonly needsDigest: boolean;
}

export interface RequirementsDigestView {
  readonly demandTopics?: RequirementsDigestResponse['demandTopics'];
  readonly appTopics?: RequirementsDigestResponse['appTopics'];
  readonly appId: string | null;
  readonly generatedAt: string;
  readonly counts: {
    readonly requirements: number;
    readonly needsDigest: number;
    readonly inFlight: number;
    readonly recentHistory: number;
  };
  readonly requirements: readonly RequirementDigestItem[];
  readonly inFlight: readonly FeedbackSummaryItem[];
  readonly recentHistory: readonly FeedbackSummaryItem[];
}

const PRIORITY_RANK: Readonly<Record<RequirementPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

export function computeNeedsDigest(item: Pick<FeedbackSummaryItem, 'updatedAt' | 'digestUpdatedAt'>): boolean {
  if (!item.digestUpdatedAt) return true;
  const updatedMs = Date.parse(item.updatedAt);
  const digestMs = Date.parse(item.digestUpdatedAt);
  if (!Number.isFinite(digestMs)) return true;
  return Number.isFinite(updatedMs) && updatedMs > digestMs;
}

export function buildRequirementsDigestView(digest: RequirementsDigestResponse): RequirementsDigestView {
  const requirements: RequirementDigestItem[] = digest.requirements.map(item => ({
    ...item,
    needsDigest: computeNeedsDigest(item),
  }));
  const needsDigest = requirements.filter(item => item.needsDigest).length;
  return {
    demandTopics: digest.demandTopics,
    appTopics: digest.appTopics,
    appId: digest.appId,
    generatedAt: digest.generatedAt,
    counts: {
      requirements: requirements.length,
      needsDigest,
      inFlight: digest.inFlight.length,
      recentHistory: digest.recentHistory.length,
    },
    requirements,
    inFlight: digest.inFlight,
    recentHistory: digest.recentHistory,
  };
}

function priorityRank(priority: RequirementPriority | null | undefined): number {
  return priority ? PRIORITY_RANK[priority] : 3;
}

export function pickNextRequirement(items: readonly RequirementDigestItem[]): RequirementDigestItem | null {
  if (items.length === 0) return null;
  const sorted = [...items].sort((a, b) => {
    if (a.needsDigest !== b.needsDigest) return a.needsDigest ? -1 : 1;
    const prioDiff = priorityRank(a.priority) - priorityRank(b.priority);
    if (prioDiff !== 0) return prioDiff;
    const contribDiff = (b.contributors?.length ?? 0) - (a.contributors?.length ?? 0);
    if (contribDiff !== 0) return contribDiff;
    const createdDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (Number.isFinite(createdDiff) && createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });
  return sorted[0] ?? null;
}

function formatRequirementLine(item: RequirementDigestItem): string {
  const tags: string[] = [];
  if (item.needsDigest) tags.push('[needs-digest]');
  if (item.priority) tags.push(`[${item.priority}]`);
  if (item.topic) tags.push(`[${item.topic}]`);
  const contribCount = item.contributors?.length ?? 0;
  const contribTag = contribCount > 1 ? ` (${contribCount} contributors)` : ` (${item.author})`;
  const text = item.aiSummary || item.messagePreview;
  return `  ${item.id}  ${item.status.padEnd(11)}  ${tags.join(' ')}${tags.length > 0 ? ' ' : ''}${item.route}${contribTag}  ${text}`;
}

function formatDigestText(view: RequirementsDigestView, nextMode: boolean): string {
  const lines: string[] = [
    `Requirements Digest${view.appId ? ` (${view.appId})` : ''}: `
    + `${view.counts.requirements} requirements (${view.counts.needsDigest} need digest), `
    + `${view.counts.inFlight} in-flight, ${view.counts.recentHistory} recent history`,
  ];

  for (const t of view.demandTopics ?? []) {
    lines.push(`${t.stage === 'candidate' ? '公共候选' : '观察'} · 近90天 · ${t.appId} · ${t.topic} · ${t.people} 人 / ${t.shops} 店 / ${t.roles} 岗位 · ${t.threads} 条 · 已创建 ${t.created} · ${t.examples.join(' ')}`);
  }
  for (const t of view.appTopics ?? []) {
    lines.push(`定制 · ${t.appId} · ${t.topic} · ${t.people} 人 / ${t.shops} 店 · 待创建 ${t.offered} / 创建中 ${t.running} / 已创建 ${t.created} / 未完成 ${t.failed}`);
  }
  if (nextMode) {
    const next = pickNextRequirement(view.requirements);
    if (!next) {
      lines.push('Next: none (no active requirements).');
      return `${lines.join('\n')}\n`;
    }
    lines.push('');
    lines.push(`Next Requirement: ${next.id}`);
    lines.push(`  Status      : ${next.status}${next.needsDigest ? ' [needs-digest]' : ''}`);
    if (next.priority) lines.push(`  Priority    : ${next.priority}`);
    if (next.topic) lines.push(`  Topic       : ${next.topic}`);
    lines.push(`  Title       : ${next.title}`);
    lines.push(`  Route       : ${next.route}`);
    lines.push(`  Contributors: ${(next.contributors && next.contributors.length > 0 ? next.contributors : [next.author]).join(', ')}`);
    lines.push(`  Summary     : ${next.aiSummary || next.messagePreview}`);
    if (next.relatedIds && next.relatedIds.length > 0) {
      lines.push(`  Related     : ${next.relatedIds.join(', ')}`);
    }
    return `${lines.join('\n')}\n`;
  }

  lines.push('');
  lines.push(`Active Requirements (${view.requirements.length}):`);
  if (view.requirements.length === 0) {
    lines.push('  (none)');
  } else {
    for (const item of view.requirements) lines.push(formatRequirementLine(item));
  }

  lines.push('');
  lines.push(`In-Flight Feedback (${view.inFlight.length}):`);
  if (view.inFlight.length === 0) {
    lines.push('  (none)');
  } else {
    for (const item of view.inFlight) lines.push(`  ${formatFeedbackListLine(item)}`);
  }

  lines.push('');
  lines.push(`Recent History (${view.recentHistory.length}):`);
  if (view.recentHistory.length === 0) {
    lines.push('  (none)');
  } else {
    for (const item of view.recentHistory) {
      const note = item.resolutionNotePreview ? ` — ${item.resolutionNotePreview}` : '';
      const commit = item.resolvedCommit ? ` [${item.resolvedCommit}]` : '';
      lines.push(`  ${item.id}  ${item.status.padEnd(11)}  ${item.title}${commit}${note}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function runRequirementsDigest(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      app: { type: 'string' },
      cwd: { type: 'string' },
      limit: { type: 'string' },
      'history-limit': { type: 'string' },
      next: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const { client, appIdFromBinding } = requireClient(parsed.values.cwd);
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : appIdFromBinding;
  const limit = parsePositiveInt(parsed.values.limit, '--limit', 200);
  const historyLimit = parsePositiveInt(parsed.values['history-limit'], '--history-limit', 100);

  const raw = await client.getRequirementsDigest({ appId, limit, historyLimit });
  const view = buildRequirementsDigestView(raw);

  if (parsed.values.json) {
    writeJson(parsed.values.next ? { ...view, next: pickNextRequirement(view.requirements) } : view);
    return 0;
  }

  process.stdout.write(formatDigestText(view, parsed.values.next));
  return 0;
}

async function runRequirementsList(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      app: { type: 'string' },
      status: { type: 'string' },
      q: { type: 'string' },
      limit: { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const { client, appIdFromBinding } = requireClient(parsed.values.cwd);
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : appIdFromBinding;
  const status: FeedbackStatus | undefined = parsed.values.status
    ? parseFeedbackStatus(parsed.values.status)
    : undefined;
  const q = parsed.values.q?.trim() || undefined;
  const limit = parsePositiveInt(parsed.values.limit, '--limit', 200);

  const items = await client.listFeedback({ appId, status, kind: 'requirement', q, limit });
  if (parsed.values.json) {
    writeJson({
      appId: appId ?? null,
      status: status ?? null,
      kind: 'requirement',
      ...(q !== undefined ? { q } : {}),
      count: items.length,
      items,
    });
    return 0;
  }

  if (items.length === 0) {
    process.stdout.write('No requirements found.\n');
    return 0;
  }

  process.stdout.write(`${items.map(formatFeedbackListLine).join('\n')}\n`);
  return 0;
}

export function printRequirementsHelp(): void {
  process.stdout.write(
    [
      'Usage: shipbox requirements <subcommand> [options]',
      '',
      'Subcommands:',
      '  digest        Fetch active requirements, in-flight feedback, and recent history (--app, --cwd, --limit, --history-limit, --next, --json)',
      '  list          List requirement threads (--app, --status, --q, --limit, --cwd, --json)',
      '',
    ].join('\n'),
  );
}

export async function runRequirementsCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    printRequirementsHelp();
    return 0;
  }
  if (sub === 'digest') return runRequirementsDigest(rest);
  if (sub === 'list') return runRequirementsList(rest);
  throw new CliUsageError(`Unknown requirements subcommand '${sub}'. Run 'shipbox requirements --help'.`);
}
