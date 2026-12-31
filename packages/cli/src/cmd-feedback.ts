import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  type FeedbackKind,
  type RequirementPriority,
  parseAppId,
  parseFeedbackKind,
  parseFeedbackStatus,
  parseRelatedIds,
  parseRequirementPriority,
  resolveProjectBinding,
} from '@shipbox/core';
import { reviewLead } from './daemon-client';
import { formatFeedbackDetailLines, formatFeedbackListLine } from './feedback-format';
import { reporterEvidence } from './reporter-evidence';
import { readReply } from './feedback-input';
import {
  createInboxClient,
  downloadFeedbackMedia,
  type InboxClient,
  MAX_ASSET_DOWNLOADS_LIMIT,
} from './inbox-client';
import {
  CliUsageError,
  loadCliGlobalConfig,
  parsePositiveInt,
  resolveInboxConnection,
  writeJson,
} from './shared';

function resolveAliasFlag(
  primary: string | undefined,
  alias: string | undefined,
  primaryName: string,
  aliasName: string,
): string | undefined {
  if (primary !== undefined && alias !== undefined) {
    throw new CliUsageError(`Specify either ${primaryName} or ${aliasName}, not both.`);
  }
  return primary ?? alias;
}

function parseNonNegativeInt(raw: string | undefined, flagName: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new CliUsageError(`${flagName} must be an integer between 0 and ${max} (got '${raw}')`);
  }
  return n;
}

function parseFeedbackKindFilter(raw: string | undefined): FeedbackKind | 'all' | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === 'all') return 'all';
  return parseFeedbackKind(trimmed);
}

export function requireClient(cwdInput: string | undefined): {
  client: InboxClient;
  appIdFromBinding: string | undefined;
  inboxUrl: string;
} {
  const cwd = path.resolve(cwdInput || process.cwd());
  const globalCfg = loadCliGlobalConfig(false);
  const conn = resolveInboxConnection(cwd, globalCfg, false);
  if (!conn) {
    throw new CliUsageError(
      'Inbox is not configured. Set inbox.url and inbox.adminToken in ~/.config/shipbox/config.json (or SHIPBOX_INBOX_URL / SHIPBOX_ADMIN_TOKEN).',
    );
  }
  return {
    client: createInboxClient({ baseUrl: conn.baseUrl, adminToken: conn.adminToken }),
    appIdFromBinding: conn.binding?.appId,
    inboxUrl: conn.baseUrl,
  };
}

async function queryFeedback(action: 'list' | 'count', argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      app: { type: 'string' },
      status: { type: 'string' },
      kind: { type: 'string' },
      source: { type: 'string' },
      q: { type: 'string' },
      limit: { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const { app, status, kind, source, q, limit, cwd, json } = parsed.values;
  if (action === 'count' && limit !== undefined) throw new CliUsageError('--limit is only supported by feedback list');
  const { client, appIdFromBinding } = requireClient(cwd);
  const filter = {
    appId: app ? parseAppId(app) : appIdFromBinding,
    status: status ? parseFeedbackStatus(status) : undefined,
    kind: parseFeedbackKindFilter(kind), q: q?.trim() || undefined, source,
  };
  const items = action === 'list'
    ? await client.listFeedback({ ...filter, limit: parsePositiveInt(limit, '--limit', 200) })
    : undefined;
  const count = items ? items.length : await client.countFeedback(filter);
  if (json) writeJson({ ...filter, appId: filter.appId ?? null, status: filter.status ?? null, count, items });
  else if (!items) process.stdout.write(`${count}\n`);
  else process.stdout.write((items.map(formatFeedbackListLine).join('\n') || 'No feedback items found.') + '\n');
  return 0;
}

const FEEDBACK_GET_USAGE = 'Usage: shipbox feedback get <id> [--reporter-only] [--asset-id <id>] [--no-screenshot] [--no-evidences] [--max-assets <0..50>] [--cache-dir <dir>] [--cwd <dir>] [--json]';
const DELIVERY_HELP = 'Local delivery attempts and observed versions: shipbox daemon work-orders --app <appId> --id <feedbackId> --json';
const REPORTER_ONLY_HELP = '--reporter-only  Reporter messages and captured page text as JSON, without AI replies. No downloads.\n--asset-id <id>  Reporter messages with just this attachment cached.';

async function runFeedbackGet(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: 'string' },
      'cache-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      'reporter-only': { type: 'boolean' },
      'asset-id': { type: 'string' },
      'no-screenshot': { type: 'boolean', default: false },
      'no-evidences': { type: 'boolean', default: false },
      'max-assets': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(FEEDBACK_GET_USAGE + '\n' + REPORTER_ONLY_HELP + '\n' + DELIVERY_HELP + '\n');
    return 0;
  }
  const id = parsed.positionals[0]?.trim();
  if (!id || parsed.positionals.length > 1) throw new CliUsageError(FEEDBACK_GET_USAGE);

  const maxAssets = parseNonNegativeInt(parsed.values['max-assets'], '--max-assets', MAX_ASSET_DOWNLOADS_LIMIT);
  const assetId = parsed.values['asset-id'];
  if (assetId !== undefined && (parsed.values['no-evidences'] || maxAssets === 0)) {
    throw new CliUsageError('--asset-id requires evidence downloads enabled');
  }
  const { client } = requireClient(parsed.values.cwd);
  const feedback = await client.getFeedback(id);
  if (parsed.values['reporter-only'] || assetId !== undefined) {
    writeJson(await reporterEvidence(feedback, client, assetId, parsed.values['cache-dir']));
    return 0;
  }
  const media = await downloadFeedbackMedia(client, feedback, {
    includeScreenshot: !parsed.values['no-screenshot'],
    includeEvidences: !parsed.values['no-evidences'],
    maxAssetDownloads: maxAssets,
    cacheDir: parsed.values['cache-dir'],
  });
  const { screenshotLocalPath, assetLocalPaths } = media;

  const payload = {
    ...feedback,
    screenshotLocalPath,
    assetLocalPaths,
    ...(media.screenshotWarning ? { screenshotWarning: media.screenshotWarning } : {}),
    ...(media.downloadErrors.length > 0 ? { downloadErrors: media.downloadErrors } : {}),
    ...(media.skippedAssetIds.length > 0 ? { skippedAssetIds: media.skippedAssetIds } : {}),
  };
  if (parsed.values.json) {
    writeJson(payload);
    return 0;
  }

  const lines = formatFeedbackDetailLines(feedback, media);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function parseNullableTextFlag(raw: string | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' || trimmed === 'null' ? null : trimmed;
}

function parseNullableIsoFlag(raw: string | undefined): string | null | undefined {
  const value = parseNullableTextFlag(raw);
  if (value === undefined || value === null) return value;
  if (value === 'now') return new Date().toISOString();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new CliUsageError('--digest-updated-at must be an ISO timestamp, "now", or "null".');
  }
  return new Date(ms).toISOString();
}

async function runFeedbackUpdate(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      status: { type: 'string' },
      'progress-note': { type: 'string' },
      progress: { type: 'string' },
      'resolution-note': { type: 'string' },
      note: { type: 'string' },
      commit: { type: 'string' },
      'release-note': { type: 'string' },
      kind: { type: 'string' },
      topic: { type: 'string' },
      'clear-topic': { type: 'boolean', default: false },
      priority: { type: 'string' },
      'ai-summary': { type: 'string' },
      'related-ids': { type: 'string' },
      'digest-updated-at': { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const id = parsed.positionals[0]?.trim();
  if (!id || parsed.positionals.length > 1) {
    throw new CliUsageError(
      'Usage: shipbox feedback update <id> [--status <st>] [--kind <feedback|requirement>] [--topic <text>|--clear-topic] [--priority <high|medium|low>] [--ai-summary <text>] [--related-ids <id1,id2>] [--progress-note <text>] [--resolution-note <text>] [--commit <sha>] [--release-note <id>] [--json]',
    );
  }

  if (parsed.values['clear-topic'] && parsed.values.topic !== undefined) {
    throw new CliUsageError('Specify either --topic or --clear-topic, not both.');
  }

  const status = parsed.values.status !== undefined ? parseFeedbackStatus(parsed.values.status) : undefined;
  const progressNote = resolveAliasFlag(parsed.values['progress-note'], parsed.values.progress, '--progress-note', '--progress');
  const resolutionNote = resolveAliasFlag(parsed.values['resolution-note'], parsed.values.note, '--resolution-note', '--note');
  const resolvedCommit = parsed.values.commit;
  const releaseNoteId = parsed.values['release-note'];
  const kind = parsed.values.kind !== undefined ? parseFeedbackKind(parsed.values.kind.trim()) : undefined;
  const topic = parsed.values['clear-topic'] ? null : parseNullableTextFlag(parsed.values.topic);
  const rawPriority = parseNullableTextFlag(parsed.values.priority);
  const priority: RequirementPriority | null | undefined =
    rawPriority === undefined || rawPriority === null ? rawPriority : parseRequirementPriority(rawPriority);
  const aiSummary = parseNullableTextFlag(parsed.values['ai-summary']);
  const rawRelatedIds = parseNullableTextFlag(parsed.values['related-ids']);
  const relatedIds = rawRelatedIds === undefined || rawRelatedIds === null
    ? rawRelatedIds
    : parseRelatedIds(rawRelatedIds.split(',').map(s => s.trim()).filter(Boolean));
  const digestUpdatedAt = parseNullableIsoFlag(parsed.values['digest-updated-at']);

  const patch = {
    ...(status !== undefined ? { status } : {}),
    ...(progressNote !== undefined ? { progressNote } : {}),
    ...(resolutionNote !== undefined ? { resolutionNote } : {}),
    ...(resolvedCommit !== undefined ? { resolvedCommit } : {}),
    ...(releaseNoteId !== undefined ? { releaseNoteId } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(aiSummary !== undefined ? { aiSummary } : {}),
    ...(relatedIds !== undefined ? { relatedIds } : {}),
    ...(digestUpdatedAt !== undefined ? { digestUpdatedAt } : {}),
  };

  if (Object.keys(patch).length === 0) {
    throw new CliUsageError(
      'Provide at least one of --status, --kind, --topic/--clear-topic, --priority, --ai-summary, --related-ids, --digest-updated-at, --progress-note, --resolution-note (--note), --commit, or --release-note.',
    );
  }

  const { client } = requireClient(parsed.values.cwd);
  const updated = await client.updateFeedback(id, patch);

  if (parsed.values.json) {
    writeJson({ feedback: updated });
  } else {
    process.stdout.write(`Updated ${updated.id} -> ${updated.status}\n`);
  }
  return 0;
}

async function runFeedbackReply(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      body: { type: 'string' },
      role: { type: 'string' },
      author: { type: 'string' },
      status: { type: 'string' },
      'progress-note': { type: 'string' },
      progress: { type: 'string' },
      'quick-reply': { type: 'string', multiple: true },
      'idempotency-key': { type: 'string' },
      'expected-message-id': { type: 'string' },
      commit: { type: 'string' },
      'release-note': { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const id = parsed.positionals[0]?.trim();
  const body = parsed.values.body?.trim();
  if (!id || parsed.positionals.length > 1 || !body) {
    throw new CliUsageError(
      'Usage: shipbox feedback reply <id> --body <text> [--idempotency-key <key>] [--expected-message-id <id>] [--role agent|system] [--status <st>] [--progress-note <text>] [--quick-reply <opt> ...] [--commit <sha>] [--release-note <id>] [--json]',
    );
  }

  const values = parsed.values;
  const input = readReply({
    body, role: values.role, author: values.author, status: values.status,
    progressNote: resolveAliasFlag(values['progress-note'], values.progress, '--progress-note', '--progress'),
    quickReplies: values['quick-reply'], resolvedCommit: values.commit, releaseNoteId: values['release-note'],
    idempotencyKey: values['idempotency-key'], expectedMessageId: values['expected-message-id'],
  });
  const { client } = requireClient(values.cwd);
  const result = await client.replyFeedback(id, input);
  if (values.json) writeJson(result);
  else {
    const { feedback, replayed } = result;
    process.stdout.write((replayed ? 'Already replied to ' : 'Replied to ') + feedback.id
      + ' (status: ' + feedback.status + ', messages: ' + (feedback.messages?.length ?? 0) + ')\n');
  }
  return 0;
}

async function runFeedbackRegisterApp(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      name: { type: 'string' },
      origin: { type: 'string', multiple: true },
      key: { type: 'string' },
      'reporter-secret': { type: 'string' },
      'require-assertion': { type: 'boolean', default: false },
      'no-require-assertion': { type: 'boolean', default: false },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const rawAppId = parsed.positionals[0]?.trim();
  if (!rawAppId || parsed.positionals.length > 1) {
    throw new CliUsageError(
      'Usage: shipbox feedback register-app <appId> --name <name> --origin <origin> [--origin ...] [--key <key>] [--reporter-secret <secret>] [--require-assertion|--no-require-assertion] [--json]',
    );
  }
  if (parsed.values['require-assertion'] && parsed.values['no-require-assertion']) {
    throw new CliUsageError('Specify either --require-assertion or --no-require-assertion, not both.');
  }
  const appId = parseAppId(rawAppId);
  const name = parsed.values.name?.trim();
  if (!name) {
    throw new CliUsageError('--name <name> is required.');
  }
  const allowedOrigins = (parsed.values.origin ?? []).map(o => o.trim()).filter(Boolean);
  if (allowedOrigins.length === 0) {
    throw new CliUsageError('At least one --origin <origin> is required.');
  }

  const requireAssertion = parsed.values['require-assertion']
    ? true
    : parsed.values['no-require-assertion']
      ? false
      : undefined;

  const { client, inboxUrl } = requireClient(parsed.values.cwd);
  const app = await client.registerApp({
    appId,
    name,
    allowedOrigins,
    ...(parsed.values.key?.trim() ? { ingestKey: parsed.values.key.trim() } : {}),
    ...(parsed.values['reporter-secret']?.trim() ? { reporterSecret: parsed.values['reporter-secret'].trim() } : {}),
    ...(requireAssertion !== undefined ? { requireAssertion } : {}),
  });

  if (parsed.values.json) {
    writeJson({ app });
    return 0;
  }

  const cleanBase = inboxUrl.replace(/\/+$/, '');
  process.stdout.write(
    [
      `Registered app '${app.appId}' (${app.name})`,
      `  ingestKey       : ${app.ingestKey}`,
      '  reporterSecret  : hidden (use --json in a private environment)',
      `  requireAssertion: ${app.requireAssertion ? 'true' : 'false'}`,
      `  allowedOrigins  : ${app.allowedOrigins.join(', ')}`,
      `  embed snippet   : <script defer src="${cleanBase}/widget.js" data-app="${app.appId}" data-key="${app.ingestKey}"></script>`,
      '',
    ].join('\n'),
  );
  return 0;
}

export async function runHookHintCommand(argv: readonly string[]): Promise<number> {
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        cwd: { type: 'string' },
        'timeout-ms': { type: 'string' },
      },
    });
    const cwd = path.resolve(parsed.values.cwd || process.cwd());
    const timeoutRaw = parsed.values['timeout-ms'];
    const timeoutMs = timeoutRaw ? Math.max(50, Math.min(10_000, Number(timeoutRaw) || 400)) : 400;

    const globalCfg = loadCliGlobalConfig(false);
    const binding = resolveProjectBinding(cwd, globalCfg);
    if (!binding) return 0;

    const baseUrl = (binding.inboxUrl ?? process.env.SHIPBOX_INBOX_URL?.trim() ?? globalCfg.inbox?.url ?? '').trim();
    const adminToken = (process.env.SHIPBOX_ADMIN_TOKEN?.trim() || globalCfg.inbox?.adminToken || '').trim();
    if (!baseUrl || !adminToken) return 0;

    const client = createInboxClient({ baseUrl, adminToken });
    const count = await client.countFeedback({
      appId: binding.appId,
      status: 'open',
      timeoutMs,
    });
    if (count > 0) {
      process.stdout.write(
        `[shipbox] ${binding.appId} 有 ${count} 条待处理用户反馈（可随时让 Agent 调用 feedback_list 查看）\n`,
      );
    }
  } catch {
  }
  return 0;
}

export function printFeedbackHelp(): void {
  process.stdout.write(
    [
      'Usage: shipbox feedback <subcommand> [options]',
      '',
      'Subcommands:',
      '  list          List feedback summaries (--app, --status, --kind, --source, --q, --limit, --json)',
      '  count         Count feedback items (--app, --status, --kind, --source, --q, --json)',
      '                Use --source observations for pending AI reports or --source all to include all sources.',
      '  get <id>      Fetch full detail and download screenshot/assets (--no-screenshot, --no-evidences, --max-assets, --json)',
      '                ' + REPORTER_ONLY_HELP,
      '                ' + DELIVERY_HELP,
      '  update <id>   Update status/curation metadata (--status, --kind, --topic|--clear-topic, --priority, --ai-summary, --related-ids, --progress-note, --resolution-note|--note, --commit, --release-note)',
      '  reply <id>    Post an agent/system reply (--body, --role, --status, --progress-note, --quick-reply, --commit, --release-note)',
      '                Retry with the same --idempotency-key. Use --expected-message-id for the last non-system message.',
      '  review <id> confirm|dismiss  Open a work order for a pending AI report or close it, through the local daemon (--json)',
      '  register-app  Register or update an app on the inbox server (--name, --origin, --key, --reporter-secret)',
      '',
    ].join('\n'),
  );
}

export async function runFeedbackCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    printFeedbackHelp();
    return 0;
  }
  if (sub === 'list' || sub === 'count') return queryFeedback(sub, rest);
  if (sub === 'get') return runFeedbackGet(rest);
  if (sub === 'update') return runFeedbackUpdate(rest);
  if (sub === 'reply') return runFeedbackReply(rest);
  if (sub === 'review') {
    const { values, positionals: [id, decision, ...extra] } = parseArgs({
      args: rest, allowPositionals: true, strict: true, options: { json: { type: 'boolean', default: false } },
    });
    if (!id || !decision || extra.length) throw new CliUsageError('Usage: shipbox feedback review <id> confirm|dismiss [--json]');
    const data = await reviewLead(id, decision);
    if (values.json) writeJson(data);
    else process.stdout.write(`${decision} ${id}\n`);
    return 0;
  }
  if (sub === 'register-app') return runFeedbackRegisterApp(rest);
  throw new CliUsageError(`Unknown feedback subcommand '${sub}'. Run 'shipbox feedback --help'.`);
}
