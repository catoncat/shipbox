import { describe, expect, test } from 'bun:test';
import {
  BoundaryValidationError,
  mimeForAssetExt,
  normalizeAssetExt,
  parseFeedbackKind,
  parseFeedbackSubmission,
  parseRelatedIds,
  parseRequirementPriority,
  verifyAssetBytes,
} from '../src/validation';

const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
const NOT_ZIP_BYTES = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof BoundaryValidationError ? err.code : 'unexpected';
  }
}

describe('requirement collection validation', () => {
  test('md/docx/pptx attachments normalize, map mime, and verify magic bytes', () => {
    expect(normalizeAssetExt('.MD')).toBe('md');
    expect(normalizeAssetExt('markdown')).toBe('md');
    expect(normalizeAssetExt('docx')).toBe('docx');
    expect(normalizeAssetExt('pptx')).toBe('pptx');
    expect(normalizeAssetExt('jpg')).toBe('jpeg');
    expect(mimeForAssetExt('md')).toBe('text/markdown; charset=utf-8');
    expect(mimeForAssetExt('docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(mimeForAssetExt('pptx')).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');

    expect(codeOf(() => verifyAssetBytes(ZIP_BYTES, 'docx', 'attachment'))).toBeNull();
    expect(codeOf(() => verifyAssetBytes(ZIP_BYTES, 'pptx', 'attachment'))).toBeNull();
    expect(codeOf(() => verifyAssetBytes(NOT_ZIP_BYTES, 'docx', 'attachment'))).toBe('invalid_asset_magic');
    expect(codeOf(() => verifyAssetBytes(NOT_ZIP_BYTES, 'pptx', 'attachment'))).toBe('invalid_asset_magic');

    expect(codeOf(() => verifyAssetBytes(new TextEncoder().encode('# 需求\n- 批量导出'), 'md', 'attachment'))).toBeNull();
    expect(codeOf(() => verifyAssetBytes(new Uint8Array([0x23, 0x00, 0x41]), 'md', 'attachment'))).toBe('invalid_asset_magic');
    expect(codeOf(() => verifyAssetBytes(ZIP_BYTES, 'docx', 'screenshot'))).toBe('invalid_asset_kind');
  });

  test('parseFeedbackKind / parseRequirementPriority accept only known values', () => {
    expect(parseFeedbackKind('feedback')).toBe('feedback');
    expect(parseFeedbackKind('requirement')).toBe('requirement');
    expect(codeOf(() => parseFeedbackKind('idea'))).toBe('invalid_kind');
    expect(codeOf(() => parseFeedbackKind(1))).toBe('invalid_kind');

    expect(parseRequirementPriority('high')).toBe('high');
    expect(parseRequirementPriority('low')).toBe('low');
    expect(codeOf(() => parseRequirementPriority('urgent'))).toBe('invalid_priority');
    expect(codeOf(() => parseRequirementPriority(null))).toBe('invalid_priority');
  });

  test('parseRelatedIds trims, dedupes, and rejects invalid shapes', () => {
    expect(parseRelatedIds([' fb_abc1 ', 'fb_abc1', 'fb_def2'])).toEqual(['fb_abc1', 'fb_def2']);
    expect(parseRelatedIds([])).toEqual([]);
    expect(codeOf(() => parseRelatedIds('fb_abc1'))).toBe('invalid_related_ids');
    expect(codeOf(() => parseRelatedIds(['ok_id1', 'bad id!']))).toBe('invalid_related_ids');
    expect(codeOf(() => parseRelatedIds([42]))).toBe('invalid_related_ids');
    expect(codeOf(() => parseRelatedIds(Array.from({ length: 21 }, (_, i) => `fb_id${i}`)))).toBe('invalid_related_ids');
  });

  test('parseFeedbackSubmission parses optional kind', () => {
    const base = { appId: 'demo-hub', message: '想要一个月度汇总看板' };
    expect(parseFeedbackSubmission({ ...base, kind: 'requirement' }).kind).toBe('requirement');
    expect(parseFeedbackSubmission(base).kind).toBeUndefined();
    expect(parseFeedbackSubmission({ ...base, kind: '' }).kind).toBeUndefined();
    expect(parseFeedbackSubmission({ ...base, kind: null }).kind).toBeUndefined();
    expect(codeOf(() => parseFeedbackSubmission({ ...base, kind: 'wish' }))).toBe('invalid_kind');
  });
});
