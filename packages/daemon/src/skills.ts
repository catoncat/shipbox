import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { TRIAGE_ROUTES, type TriageRoute, type WorkOrderTrack } from './types';

export type SkillSource = 'agents' | 'gemini' | 'custom';

export interface InstalledSkill {
  readonly id: string;
  readonly name: string;
  readonly source: SkillSource;
  readonly path: string;
  readonly description: string;
}

export const DEFAULT_SKILLS_BY_ROUTE = Object.fromEntries<readonly string[]>(
  TRIAGE_ROUTES.map(route => [route, []]),
) as Readonly<Record<TriageRoute, readonly string[]>>;

function skillMetadata(text: string, id: string) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  type Metadata = { name?: unknown; description?: unknown };
  let meta: Metadata | null = null;
  if (front) {
    try { meta = Bun.YAML.parse(front[1]!) as Metadata; } catch { /* Fall back to Markdown. */ }
  }
  const body = text.slice(front?.[0].length ?? 0);
  const name = typeof meta?.name === 'string' && meta.name.trim();
  const description = typeof meta?.description === 'string' && meta.description.replace(/\s+/g, ' ').trim();
  return {
    name: name || body.match(/^#+\s*(.+)/m)?.[1]?.trim() || id,
    description: description || body.split('\n').map(line => line.trim()).find(line => line && !/^[#>]/.test(line))?.slice(0, 200) || '',
  };
}

export function discoverInstalledSkills(homeDir = resolveHomeDir(), extraDirs: readonly string[] = []): InstalledSkill[] {
  const skills = new Map<string, InstalledSkill>();
  function scan(dir: string, source: SkillSource) {
    let ids: string[];
    try { ids = readdirSync(dir).sort(); } catch { return; }
    for (const id of ids) {
      if (id.startsWith('.') || skills.has(id)) continue;
      const file = path.resolve(dir, id, 'SKILL.md');
      let text: string;
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      skills.set(id, { id, path: file, source, ...skillMetadata(text, id) });
    }
  }
  const fromEnv = (process.env.SHIPBOX_SKILL_DIRS ?? '').split(path.delimiter).map(s => s.trim()).filter(Boolean);
  for (const dir of [...extraDirs, ...fromEnv]) {
    scan(dir.startsWith('~/') ? path.join(homeDir, dir.slice(2)) : dir, 'custom');
  }
  scan(path.join(homeDir, '.agents', 'skills'), 'agents');
  scan(path.join(homeDir, '.gemini', 'config', 'skills'), 'gemini');
  return [...skills.values()];
}

export function resolveSkillsForRoute(opts: {
  readonly route: TriageRoute;
  readonly track?: WorkOrderTrack;
  readonly policySkills?: readonly string[];
  readonly extraRecommended?: readonly string[];
  readonly catalog: readonly InstalledSkill[];
}): InstalledSkill[] {
  const base = opts.policySkills ?? DEFAULT_SKILLS_BY_ROUTE[opts.route];
  const ids = new Set([...base, ...(opts.extraRecommended ?? [])].map(id => id.trim()));
  return [...ids].flatMap(id => opts.catalog.find(skill => skill.id === id) ?? []);
}

export function findMissingSkillIds(
  policySkills: readonly string[] | undefined,
  catalog: readonly InstalledSkill[],
): string[] {
  if (!policySkills?.length) return [];
  const present = new Set(catalog.map(skill => skill.id));
  return [...new Set(policySkills.map(id => id.trim()).filter(id => id && !present.has(id)))];
}

export function selectTriageAvailableSkillIds(opts: {
  readonly catalog: readonly InstalledSkill[];
  readonly configuredIds: readonly string[];
  readonly explicitCatalog?: boolean;
}): string[] {
  if (opts.explicitCatalog) return opts.catalog.map(skill => skill.id);
  const configured = new Set(opts.configuredIds.map(id => id.trim()).filter(Boolean));
  return opts.catalog
    .filter(skill => skill.source === 'custom' || configured.has(skill.id))
    .map(skill => skill.id);
}

export function buildSkillInjectionPrompt(skills: readonly InstalledSkill[]): string {
  if (skills.length === 0) return '';
  const lines = ['Read and apply these installed skills before acting:'];
  for (const { id, path, description } of skills) {
    lines.push(`- ${id}: ${path}${description ? ' (' + description.slice(0, 120) + ')' : ''}`);
  }
  return lines.join('\n');
}
