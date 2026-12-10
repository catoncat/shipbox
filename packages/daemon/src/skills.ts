import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import type { TriageRoute, WorkOrderTrack } from './types';

export type SkillSource = 'agents' | 'gemini' | 'custom';

export interface InstalledSkill {
  readonly id: string;
  readonly name: string;
  readonly source: SkillSource;
  readonly path: string;
  readonly description: string;
}

export const DEFAULT_SKILLS_BY_ROUTE: Readonly<Record<TriageRoute, readonly string[]>> = {
  ignore: [],
  merge: [],
  append_rex: [],
  reply_user: [],
  needs_human: [],
  auto_acp: [],
  escalate_rex: [],
};

export const DEFAULT_AUTO_ACP_SKILLS_BY_TRACK: Readonly<Record<WorkOrderTrack, readonly string[]>> = {
  A: [],
  B: [],
  C: [],
};

export function getDefaultSkillsForRoute(route: TriageRoute, track?: WorkOrderTrack): readonly string[] {
  if (route === 'auto_acp' && track) return DEFAULT_AUTO_ACP_SKILLS_BY_TRACK[track];
  return DEFAULT_SKILLS_BY_ROUTE[route];
}

const isFile = (filePath: string): boolean => {
  try { return statSync(filePath).isFile(); } catch { return false; }
};

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseSkillMetadata(content: string, fallbackName: string): { name: string; description: string } {
  let name = '';
  let description = '';
  let body = content;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (fmMatch) {
    body = content.slice(fmMatch[0].length);
    let blockKey: 'name' | 'description' | null = null;
    const blockLines: string[] = [];
    const flushBlock = () => {
      if (!blockKey) return;
      const joined = blockLines.map(l => l.trim()).filter(Boolean).join(' ');
      if (blockKey === 'name' && !name) name = joined;
      if (blockKey === 'description' && !description) description = joined;
      blockKey = null;
      blockLines.length = 0;
    };

    for (const line of fmMatch[1]!.split(/\r?\n/)) {
      if (blockKey && (/^[ \t]+/.test(line) || line.trim() === '')) {
        blockLines.push(line);
        continue;
      }
      flushBlock();
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const val = kv[2]!.trim();
      if (key !== 'name' && key !== 'description') continue;
      if (val === '|' || val === '|-' || val === '>' || val === '>-' || val === '') {
        blockKey = key;
      } else if (key === 'name') {
        name = unquoteYaml(val);
      } else {
        description = unquoteYaml(val);
      }
    }
    flushBlock();
  }

  if (!name || !description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#')) {
        if (!name) name = line.replace(/^#+\s*/, '').trim();
      } else if (!description && !line.startsWith('>')) {
        description = line.slice(0, 200);
        break;
      }
    }
  }
  return { name: name || fallbackName, description };
}

function readSkillEntry(filePath: string, id: string, fallbackName: string, source: SkillSource): InstalledSkill | null {
  if (!isFile(filePath)) return null;
  let content: string;
  try { content = readFileSync(filePath, 'utf8'); } catch { return null; }
  const meta = parseSkillMetadata(content, fallbackName);
  return { id, name: meta.name, source, path: path.resolve(filePath), description: meta.description };
}

function listDirSorted(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

function scanSkillDirs(rootDir: string, source: SkillSource, seen: Set<string>, out: InstalledSkill[]): void {
  for (const name of listDirSorted(rootDir)) {
    if (name.startsWith('.') || seen.has(name)) continue;
    const skill = readSkillEntry(path.join(rootDir, name, 'SKILL.md'), name, name, source);
    if (skill) {
      seen.add(skill.id);
      out.push(skill);
    }
  }
}

export function discoverInstalledSkills(homeDir = resolveHomeDir(), extraDirs?: readonly string[]): InstalledSkill[] {
  const root = path.resolve(homeDir);
  const seen = new Set<string>();
  const out: InstalledSkill[] = [];
  const envDirs = (process.env.SHIPBOX_SKILL_DIRS ?? '')
    .split(path.delimiter)
    .map(s => s.trim())
    .filter(Boolean);
  for (const rawDir of [...(extraDirs ?? []), ...envDirs]) {
    const resolved = rawDir.startsWith('~/') ? path.join(root, rawDir.slice(2)) : path.resolve(rawDir);
    scanSkillDirs(resolved, 'custom', seen, out);
  }
  scanSkillDirs(path.join(root, '.agents', 'skills'), 'agents', seen, out);
  scanSkillDirs(path.join(root, '.gemini', 'config', 'skills'), 'gemini', seen, out);
  return out;
}

export function resolveSkillsForRoute(opts: {
  readonly route: TriageRoute;
  readonly track?: WorkOrderTrack;
  readonly policySkills?: readonly string[];
  readonly extraRecommended?: readonly string[];
  readonly catalog: readonly InstalledSkill[];
}): InstalledSkill[] {
  const byId = new Map<string, InstalledSkill>();
  for (const skill of opts.catalog) {
    if (!byId.has(skill.id)) byId.set(skill.id, skill);
  }
  const baseIds = opts.policySkills !== undefined ? opts.policySkills : getDefaultSkillsForRoute(opts.route, opts.track);
  const seen = new Set<string>();
  const resolved: InstalledSkill[] = [];
  for (const rawId of [...baseIds, ...(opts.extraRecommended ?? [])]) {
    const id = rawId.trim();
    const found = id && !seen.has(id) ? byId.get(id) : undefined;
    if (found) {
      seen.add(id);
      resolved.push(found);
    }
  }
  return resolved;
}

export function buildSkillInjectionPrompt(skills: readonly InstalledSkill[]): string {
  if (skills.length === 0) return '';
  const lines: string[] = ['Read and apply these installed skills before acting:'];
  for (const skill of skills) {
    const desc = skill.description.replace(/\s+/g, ' ').trim();
    const suffix = desc ? ` (${desc.length > 120 ? `${desc.slice(0, 117)}...` : desc})` : '';
    lines.push(`- ${skill.id}: ${skill.path}${suffix}`);
  }
  return lines.join('\n');
}
