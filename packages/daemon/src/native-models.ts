import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ExecCmdFn } from './exec';
import type { RunnerModelDiscoveryStatus } from './model-discovery';

type NativeCatalog = { ids: string[]; status: RunnerModelDiscoveryStatus };
const ids = (list: unknown[]) => [...new Set(list.filter((v): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:+/_[\]-]*$/.test(v)))];

function snapshot(models: string[], source: 'cache' | 'live', refreshedAt: string | null, error: string | null = null): NativeCatalog {
  return { ids: models, status: { source: models.length ? source : 'fallback', count: models.length, refreshedAt, error } };
}

// Use the CLI's account-filtered cache. Never copy credentials or send a model prompt for discovery.
export function codexCatalog(home: string): NativeCatalog {
  const dir = process.env.CODEX_HOME?.trim() || path.join(home, '.codex');
  try {
    const data = JSON.parse(readFileSync(path.join(dir, 'models_cache.json'), 'utf8'));
    const models = ids(data.models.filter((m: {visibility?: string}) => m?.visibility === 'list')
      .map((m: {slug: string}) => m.slug));
    return snapshot(models, 'cache', typeof data.fetched_at === 'string' ? data.fetched_at : null);
  } catch {
    return snapshot([], 'cache', null, 'No Codex model cache');
  }
}

// Claude Code's local options are only a subset. Leave the CLI default available.
export function claudeCatalog(home: string): NativeCatalog {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim();
  try {
    const data = JSON.parse(readFileSync(dir ? path.join(dir, '.claude.json') : path.join(home, '.claude.json'), 'utf8'));
    const models = ids((data.additionalModelOptionsCache ?? []).map((m: {value?: string}) => m?.value));
    return snapshot(models, 'cache', null);
  } catch {
    return snapshot([], 'cache', null, 'No Claude Code model cache');
  }
}

// A catalog is scoped to one daemon. Coalesce refreshes and never copy Pi provider IDs into Amp.
export function ampCatalog(exec: ExecCmdFn, now: () => number, ttl: number, errorTtl: number, timeoutMs: number) {
  let last = snapshot([], 'cache', null);
  let pending: Promise<NativeCatalog> | undefined;
  let expires = -Infinity;
  async function probe() {
    try {
      const res = await exec(process.env.SHIPBOX_AMP_BIN || 'amp', ['models', '--json'], { timeoutMs });
      if (res.exitCode !== 0) throw new Error();
      const models = JSON.parse(res.stdout).models as { id: string; available: boolean }[];
      const choices = ids(models.filter(m => m.available === true && m.id?.includes('/')).map(m => m.id));
      last = snapshot(choices, 'live', new Date(now()).toISOString());
      expires = now() + ttl;
    } catch {
      last = snapshot(last.ids, 'cache', last.status.refreshedAt, 'Amp model lookup failed');
      expires = now() + errorTtl;
    }
    return last;
  }
  return async (refresh: boolean, wait: boolean) => {
    if (refresh || now() >= expires) pending ??= probe().finally(() => { pending = undefined; });
    if (wait && pending) return pending;
    return snapshot(last.ids, 'cache', last.status.refreshedAt, last.status.error);
  };
}
