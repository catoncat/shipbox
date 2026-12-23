import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  buildPublicReleaseNotes,
  buildReleaseCostSummary,
  type GlobalShipboxConfig,
  parseSafeRelativeRepoPath,
  readReleaseNotes,
} from '@shipbox/core';
import { CliUsageError, writeJson } from './shared';

export interface ReleaseExportContext {
  readonly repoRoot: string;
  readonly absDir: string;
  readonly defaultPublicPath?: string;
  readonly defaultCostsPath?: string;
}

function realOrResolve(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function resolveSafeExportTarget(repoRoot: string, notesAbsDir: string, rawPath: string, flagName: string): string {
  const rel = parseSafeRelativeRepoPath(rawPath, flagName);
  if (!rel) throw new CliUsageError(`${flagName} must be a non-empty relative path inside the repository.`);
  const rootReal = realOrResolve(repoRoot);
  const notesReal = realOrResolve(notesAbsDir);
  const absTarget = path.resolve(rootReal, rel);
  const relToRoot = path.relative(rootReal, absTarget);
  if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new CliUsageError(`${flagName} escapes repository root: ${rawPath}`);
  }
  const relToNotes = path.relative(notesReal, absTarget);
  if (relToNotes === '' || (!relToNotes.startsWith('..') && !path.isAbsolute(relToNotes))) {
    throw new CliUsageError(`${flagName} must not write inside release-notes directory (${notesAbsDir})`);
  }
  return absTarget;
}

export function findCrossProjectSessionConflicts(opts: {
  readonly sessions: readonly { readonly sessionId: string; readonly workspacePaths: readonly string[] }[];
  readonly currentAppId?: string;
  readonly currentRepoRoot: string;
  readonly globalCfg: GlobalShipboxConfig;
}): string[] {
  const curRootReal = realOrResolve(opts.currentRepoRoot).toLowerCase();
  const otherProjects: Array<{ name: string; rootLower: string }> = [];
  for (const [key, preset] of Object.entries(opts.globalCfg.projects)) {
    const appId = preset.appId ?? key;
    if (opts.currentAppId && appId === opts.currentAppId) continue;
    if (!preset.repoPath) continue;
    const rootLower = realOrResolve(preset.repoPath).toLowerCase();
    if (rootLower === curRootReal) continue;
    otherProjects.push({ name: appId, rootLower });
  }
  if (otherProjects.length === 0) return [];

  const warnings: string[] = [];
  for (const s of opts.sessions) {
    const hitApps = new Set<string>();
    for (const rawWs of s.workspacePaths) {
      const wsLower = rawWs.trim().toLowerCase();
      if (!wsLower) continue;
      for (const proj of otherProjects) {
        if (wsLower === proj.rootLower || wsLower.startsWith(`${proj.rootLower}/`)) {
          hitApps.add(proj.name);
        }
      }
    }
    if (hitApps.size > 0) {
      warnings.push(
        `session ${s.sessionId.slice(0, 8)} also mounted [${[...hitApps].sort().join(', ')}]`,
      );
    }
  }
  return warnings;
}

export async function runReleaseExportCommand(
  argv: readonly string[],
  resolveCtx: (cwdInput: string | undefined, dirOverride?: string) => ReleaseExportContext,
): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      public: { type: 'string' },
      costs: { type: 'string' },
      cwd: { type: 'string' },
      dir: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const ctx = resolveCtx(parsed.values.cwd, parsed.values.dir);
  const manifest = await readReleaseNotes(ctx.absDir);
  const publicPayload = buildPublicReleaseNotes(manifest);
  const costsPayload = buildReleaseCostSummary(manifest);

  const publicOut = parsed.values.public?.trim() || ctx.defaultPublicPath;
  const costsOut = parsed.values.costs?.trim() || ctx.defaultCostsPath;

  if (!publicOut && !costsOut) {
    if (parsed.values.json) {
      writeJson({ dir: ctx.absDir, public: publicPayload, costs: costsPayload });
      return 0;
    }
    throw new CliUsageError(
      'Specify --public <path>, --costs <path>, --json, or configure releaseNotes.exports in .shipbox.json.',
    );
  }

  const written: { public?: string; costs?: string } = {};
  if (publicOut) {
    const abs = resolveSafeExportTarget(ctx.repoRoot, ctx.absDir, publicOut, '--public');
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(publicPayload, null, 2)}\n`, 'utf8');
    written.public = abs;
  }
  if (costsOut) {
    const abs = resolveSafeExportTarget(ctx.repoRoot, ctx.absDir, costsOut, '--costs');
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(costsPayload, null, 2)}\n`, 'utf8');
    written.costs = abs;
  }

  if (parsed.values.json) {
    writeJson({
      ok: true,
      dir: ctx.absDir,
      notesCount: publicPayload.notes.length,
      costedNotes: costsPayload.costedNotes,
      totalCostCny: costsPayload.totalCostCny,
      written,
    });
    return 0;
  }

  const lines = [
    `Exported ${publicPayload.notes.length} release note(s) from ${ctx.absDir}`,
    ...(written.public ? [`  public: ${written.public}`] : []),
    ...(written.costs ? [`  costs : ${written.costs}`] : []),
    '',
  ];
  process.stdout.write(lines.join('\n'));
  return 0;
}
