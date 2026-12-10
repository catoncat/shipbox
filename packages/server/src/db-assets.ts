import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AllowedAssetExt, AssetKind, AssetSummary } from '../../core/src/types';
import {
  BoundaryValidationError,
  isImageAssetExt,
  mimeForAssetExt,
  normalizeAssetExt,
  sanitizeOriginalFilename,
  verifyAssetBytes,
} from '../../core/src/validation';

export interface AssetRow {
  id: string;
  app_id: string;
  reporter_key: string | null;
  kind: string;
  ext: string;
  mime: string;
  original_name: string;
  size_bytes: number;
  sha256: string;
  linked_thread_id: string | null;
  created_at: string;
}

export interface StoredAssetBinary {
  readonly summary: AssetSummary;
  readonly appId: string;
  readonly reporterKey: string | null;
  readonly linkedThreadId: string | null;
  readonly bytes: Uint8Array;
}

export interface CreateAssetInput {
  readonly appId: string;
  readonly reporterKey: string | null;
  readonly kind: AssetKind;
  readonly ext: AllowedAssetExt;
  readonly originalName: string;
  readonly bytes: Uint8Array;
  readonly linkedThreadId?: string | null;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const generateAssetId = (): string => `ast_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;

export function assetRowToSummary(row: AssetRow): AssetSummary {
  const ext = normalizeAssetExt(row.ext) ?? 'png';
  return {
    id: row.id,
    kind: row.kind === 'screenshot' ? 'screenshot' : 'attachment',
    ext,
    mime: row.mime || mimeForAssetExt(ext),
    originalName: row.original_name,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  };
}

export class AssetRepo {
  private readonly assetsDir: string;
  private lastPruneAtMs = 0;

  constructor(private readonly db: Database, dataDir: string) {
    this.assetsDir = path.resolve(dataDir, 'assets');
    mkdirSync(this.assetsDir, { recursive: true });
  }

  resolveAssetPath(id: string, ext: AllowedAssetExt): string {
    if (!SAFE_ID_RE.test(id)) {
      throw new BoundaryValidationError('invalid_asset_path', 'Invalid asset id');
    }
    const resolved = path.resolve(this.assetsDir, `${id}.${ext}`);
    if (!resolved.startsWith(`${this.assetsDir}${path.sep}`)) {
      throw new BoundaryValidationError('invalid_asset_path', 'Asset path escapes storage root');
    }
    return resolved;
  }

  private writeAtomic(id: string, ext: AllowedAssetExt, bytes: Uint8Array): string {
    const target = this.resolveAssetPath(id, ext);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, target);
      return target;
    } catch (err) {
      if (existsSync(tmp)) unlinkSync(tmp);
      throw err;
    }
  }

  insertAssetRecord(input: CreateAssetInput): { readonly summary: AssetSummary; readonly filePath: string } {
    verifyAssetBytes(input.bytes, input.ext, input.kind);
    const id = generateAssetId();
    const mime = mimeForAssetExt(input.ext);
    const originalName = sanitizeOriginalFilename(input.originalName, input.ext);
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const createdAt = new Date().toISOString();
    const filePath = this.writeAtomic(id, input.ext, input.bytes);

    try {
      this.db.run(
        `INSERT INTO assets (
           id, app_id, reporter_key, kind, ext, mime, original_name, size_bytes, sha256, linked_thread_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.appId,
          input.reporterKey,
          input.kind,
          input.ext,
          mime,
          originalName,
          input.bytes.byteLength,
          sha256,
          input.linkedThreadId ?? null,
          createdAt,
        ],
      );
    } catch (err) {
      if (existsSync(filePath)) unlinkSync(filePath);
      throw err;
    }

    return {
      summary: {
        id,
        kind: input.kind,
        ext: input.ext,
        mime,
        originalName,
        sizeBytes: input.bytes.byteLength,
        createdAt,
      },
      filePath,
    };
  }

  createAsset(input: CreateAssetInput): AssetSummary {
    const { summary } = this.insertAssetRecord(input);
    const nowMs = Date.now();
    if (nowMs - this.lastPruneAtMs > 10 * 60 * 1000) {
      this.lastPruneAtMs = nowMs;
      this.pruneOrphanAssets(24 * 60 * 60 * 1000, nowMs);
    }
    return summary;
  }

  getAssetRow(id: string): AssetRow | null {
    if (!SAFE_ID_RE.test(id)) return null;
    return this.db.query<AssetRow, [string]>('SELECT * FROM assets WHERE id = ?').get(id) ?? null;
  }

  getAssetBinary(id: string): StoredAssetBinary | null {
    const row = this.getAssetRow(id);
    if (!row) return null;
    const ext = normalizeAssetExt(row.ext);
    if (!ext) return null;
    const filePath = this.resolveAssetPath(row.id, ext);
    if (!existsSync(filePath)) return null;
    return {
      summary: assetRowToSummary(row),
      appId: row.app_id,
      reporterKey: row.reporter_key,
      linkedThreadId: row.linked_thread_id,
      bytes: new Uint8Array(readFileSync(filePath)),
    };
  }

  assertAndLinkAssets(
    assetIds: readonly string[],
    appId: string,
    reporterKey: string | null,
    threadId: string,
  ): Map<string, AssetRow> {
    const out = new Map<string, AssetRow>();
    const uniqueIds = [...new Set(assetIds.filter(Boolean))];
    for (const assetId of uniqueIds) {
      const row = this.getAssetRow(assetId);
      if (!row || row.app_id !== appId) {
        throw new BoundaryValidationError('asset_not_found', `Asset '${assetId}' not found for app`, 400);
      }
      if (row.reporter_key && reporterKey && row.reporter_key !== reporterKey) {
        throw new BoundaryValidationError('asset_forbidden', `Asset '${assetId}' does not belong to reporter`, 403);
      }
      if (row.reporter_key && !reporterKey) {
        throw new BoundaryValidationError('asset_forbidden', `Asset '${assetId}' requires matching reporter`, 403);
      }
      if (row.linked_thread_id && row.linked_thread_id !== threadId) {
        throw new BoundaryValidationError('asset_already_linked', `Asset '${assetId}' is already linked`, 409);
      }
      out.set(assetId, row);
    }

    for (const assetId of uniqueIds) {
      this.db.run(
        'UPDATE assets SET linked_thread_id = ?, reporter_key = COALESCE(reporter_key, ?) WHERE id = ?',
        [threadId, reporterKey, assetId],
      );
    }
    return out;
  }

  findPrimaryImageAssetId(assetMap: Map<string, AssetRow>, orderedIds: readonly (string | undefined)[]): string | null {
    for (const id of orderedIds) {
      if (!id) continue;
      const row = assetMap.get(id);
      if (!row) continue;
      const ext = normalizeAssetExt(row.ext);
      if (ext && isImageAssetExt(ext)) return row.id;
    }
    return null;
  }

  pruneOrphanAssets(maxAgeMs = 24 * 60 * 60 * 1000, nowMs = Date.now()): number {
    const cutoffIso = new Date(nowMs - Math.max(0, maxAgeMs)).toISOString();
    const rows = this.db.query<Pick<AssetRow, 'id' | 'ext'>, [string]>(
      'SELECT id, ext FROM assets WHERE linked_thread_id IS NULL AND created_at < ?',
    ).all(cutoffIso);
    if (rows.length === 0) return 0;

    let removed = 0;
    for (const row of rows) {
      const ext = normalizeAssetExt(row.ext);
      if (ext) {
        try {
          const p = this.resolveAssetPath(row.id, ext);
          if (existsSync(p)) unlinkSync(p);
        } catch {
        }
      }
      this.db.run('DELETE FROM assets WHERE id = ? AND linked_thread_id IS NULL', [row.id]);
      removed += 1;
    }
    return removed;
  }
}
