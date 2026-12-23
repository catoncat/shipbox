import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Provider-qualified model ids from Pi's local models.json (`provider/model-id`). */
export function listPiModels(homeDir: string): string[] {
  try {
    const rawDir = process.env.PI_CODING_AGENT_DIR?.trim();
    const agentDir = rawDir ? path.resolve(rawDir.replace(/^~(?=$|\/)/, homeDir)) : path.join(homeDir, '.pi', 'agent');
    const raw = JSON.parse(readFileSync(path.join(agentDir, 'models.json'), 'utf8')) as {
      providers?: Record<string, { models?: ReadonlyArray<{ id?: unknown }> }>;
    };
    const out: string[] = [];
    for (const [provider, entry] of Object.entries(raw.providers ?? {})) {
      if (!Array.isArray(entry?.models)) continue;
      for (const model of entry.models) {
        if (typeof model?.id === 'string' && model.id.trim()) out.push(`${provider}/${model.id.trim()}`);
      }
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}
