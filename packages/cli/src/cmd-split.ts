import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  applySplit, configureSplitLimits, DaemonStore, loadDaemonLocalConfig, parseSplitProposal, proposeSplit,
  resolveDaemonConfigPath, resolveDaemonDbPath, resolveDaemonHttpPort, rollbackSplit, SplitError,
  type SplitMode, type SplitProposal,
} from '@shipbox/daemon';
import { CliUsageError, resolveHomeDir, writeJson } from './shared';

function readPlanSource(pathOrDash: string): unknown {
  const raw = pathOrDash === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(pathOrDash, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new CliUsageError(`Invalid split plan JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function daemonPort(homeDir: string): Promise<number | null> {
  const port = resolveDaemonHttpPort(homeDir);
  if (port <= 0) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    return res.ok ? port : null;
  } catch {
    return null;
  }
}

async function postSplit(port: number, id: string, suffix: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/api/work-orders/${encodeURIComponent(id)}/split/${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as Record<string, unknown>;
  if (!res.ok) throw new CliUsageError(String(data.error ?? `HTTP ${res.status}`));
  return data;
}

export async function runSplitCommand(argv: readonly string[]): Promise<number> {
  configureSplitLimits(loadDaemonLocalConfig(resolveDaemonConfigPath(resolveHomeDir())).splitLimits ?? null);
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: {
      propose: { type: 'string' },
      plan: { type: 'string' },
      apply: { type: 'boolean', default: false },
      rollback: { type: 'boolean', default: false },
      key: { type: 'string' },
      'plan-hash': { type: 'string' },
      mode: { type: 'string' },
      'no-dispatch': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const id = parsed.positionals[0]?.trim();
  if (!id || parsed.positionals.length > 1) {
    throw new CliUsageError(
      'Usage: shipbox split <workOrderId> (--propose <plan.json|-> | --plan <plan.json|-> | --rollback) [--apply] [--plan-hash <hash>] [--key <idempotencyKey>] [--mode sequential|parallel] [--no-dispatch] [--json]',
    );
  }
  const modeRaw = parsed.values.mode?.trim();
  if (modeRaw && modeRaw !== 'sequential' && modeRaw !== 'parallel') {
    throw new CliUsageError("--mode must be 'sequential' or 'parallel'");
  }
  const mode = modeRaw as SplitMode | undefined;
  if (parsed.values.rollback && (parsed.values.propose !== undefined || parsed.values.plan !== undefined || parsed.values.apply)) {
    throw new CliUsageError('--rollback cannot be combined with --propose/--plan/--apply');
  }
  if (parsed.values.rollback) {
    const port = await daemonPort(resolveHomeDir());
    if (port) {
      const data = await postSplit(port, id, 'rollback', {});
      if (parsed.values.json) writeJson({ ok: true, ...data });
      else process.stdout.write(`${id} 拆分已回滚，移除 ${((data.removed as unknown[] | undefined) ?? []).length} 条记录\n`);
      return 0;
    }
    const homeDir = resolveHomeDir();
    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    try {
      const result = rollbackSplit(store, { workOrderId: id });
      if (parsed.values.json) writeJson({ ok: true, ...result });
      else process.stdout.write(`${result.parent.id} 拆分已回滚，移除 ${result.removed.length} 条记录\n`);
      return 0;
    } catch (err) {
      if (err instanceof SplitError) throw new CliUsageError(err.message);
      throw err;
    } finally {
      store.close();
    }
  }
  const planPath = parsed.values.propose ?? parsed.values.plan;
  const isProposeFile = parsed.values.propose !== undefined;
  let rawPlan: unknown;
  if (planPath !== undefined) rawPlan = readPlanSource(planPath);
  if (isProposeFile && !parsed.values.apply) {
    const plan = parseSplitProposal(rawPlan);
    const port = await daemonPort(resolveHomeDir());
    if (port) {
      const data = await postSplit(port, id, 'propose', plan);
      if (parsed.values.json) writeJson({ ok: true, ...data });
      else process.stdout.write(`${id} 拆分方案已保存（${plan.items.length} 项待确认）\n`);
      return 0;
    }
    const homeDir = resolveHomeDir();
    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    try {
      const parent = proposeSplit(store, { workOrderId: id, plan });
      if (parsed.values.json) writeJson({ ok: true, parent });
      else process.stdout.write(`${parent.id} 拆分方案已保存（${plan.items.length} 项待确认，daemon 未运行，未落单）\n`);
      return 0;
    } finally {
      store.close();
    }
  }
  const port = await daemonPort(resolveHomeDir());
  let plan: SplitProposal | undefined;
  if (rawPlan !== undefined) plan = parseSplitProposal(rawPlan);
  if (port) {
    const data = await postSplit(port, id, 'apply', {
      ...(plan ? { items: plan.items } : {}),
      ...(parsed.values.key ? { idempotencyKey: parsed.values.key } : {}),
      ...((parsed.values['plan-hash'] ?? plan?.planHash) ? { expectedPlanHash: parsed.values['plan-hash'] ?? plan?.planHash } : {}),
      ...(mode ? { mode } : {}),
      dispatch: !parsed.values['no-dispatch'],
    });
    if (parsed.values.json) writeJson({ ok: true, ...data });
    else {
      const children = (data.children as unknown[] | undefined) ?? [];
      const reqs = (data.requirements as unknown[] | undefined) ?? [];
      process.stdout.write(`${id} 已拆分：子单 ${children.length}，需求 ${reqs.length}${data.alreadyApplied ? '（幂等命中）' : ''}\n`);
    }
    return 0;
  }
  const homeDir = resolveHomeDir();
  const store = new DaemonStore(resolveDaemonDbPath(homeDir));
  try {
    const result = applySplit(store, {
      workOrderId: id, items: plan, idempotencyKey: parsed.values.key,
      expectedPlanHash: parsed.values['plan-hash'] ?? plan?.planHash, mode,
      autoDispatch: !parsed.values['no-dispatch'],
    });
    if (parsed.values.json) writeJson({ ok: true, ...result });
    else process.stdout.write(`${result.parent.id} 已拆分：子单 ${result.children.length}，需求 ${result.requirements.length}（daemon 未运行，未派发）\n`);
    return 0;
  } catch (err) {
    if (err instanceof SplitError) throw new CliUsageError(err.message);
    throw err;
  } finally {
    store.close();
  }
}
