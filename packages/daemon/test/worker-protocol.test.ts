import { describe, expect, test } from 'bun:test';
import { parseReviewDecision, parseWorkerProtocol } from '../src/worker-protocol';

const block = (body: string) => `\`\`\`shipbox-worker\n${body}\n\`\`\``;
const parse = (result: object) => parseWorkerProtocol(block(JSON.stringify(result)));

describe('worker protocol', () => {
  test('distinguishes absent, invalid and valid blocks even with legacy directives', () => {
    const prose = 'NO_CODE_CHANGE: true\nUSER_SUMMARY: 可在排档页面查询。\n```json\n{"action":"deliver"}\n```';
    const valid = block('{"version":1,"action":"needs_info","needsInfo":{"body":"请问是哪个页面？"}}');
    expect(parseWorkerProtocol(prose)).toEqual({ kind: 'absent' });
    expect(parseWorkerProtocol(`${prose}\n${valid}`)).toMatchObject({ kind: 'valid', result: { action: 'needs_info' } });

    for (const marked of [
      '```shipbox-worker\n{"version":1,',
      '```shipbox-worker json\n{}\n```',
      block('{broken'),
      block('[]'),
      block('{"version":2,"action":"no_code","userSummary":"已说明原因。"}'),
      block('{"version":1,"action":"needs_info","act\\u0069on":"no_code","userSummary":"已说明原因。"}'),
      `${valid}\nNO_CODE_CHANGE: true`,
      `${valid}\n${block('{broken')}`,
    ]) {
      expect(parseWorkerProtocol(`${prose}\n${marked}`)).toMatchObject({ kind: 'invalid' });
    }
    // A note that arrives as the worker finishes makes it answer again.
    const later = block('{"version":1,"action":"deliver","userSummary":"已按补充要求改好。"}');
    expect(parseWorkerProtocol(`${valid}\n补充已处理。\n${later}`)).toMatchObject({ kind: 'valid', result: { action: 'deliver' } });
  });

  test.each([
    { action: 'deliver', userSummary: '已说明原因。', needsInfo: { body: '还有关键问题？' } },
    { action: 'no_code', userSummary: '<说明>' },
    { action: 'needs_info', needsInfo: { body: '想在哪个页面查看？', quickReplies: '排档' } },
    { action: 'defer', userSummary: '已记录这个想法。', deferReason: ' ' },
    { action: 'deliver', userSummary: '已改好。', quickReplies: ['开放本店'] },
  ])('rejects invalid action fields %j', fields => {
    expect(parse({ version: 1, ...fields })).toMatchObject({ kind: 'invalid' });
  });

  test.each([
    { action: 'deliver', userSummary: '已修复显示。', proofTarget: { route: '//host/path' } },
    { action: 'deliver', userSummary: '已修复显示。', proofTarget: { clicks: [1] } },
    { action: 'deliver', userSummary: '已修复显示。', proofTarget: { expectText: '列表' } },
  ])('discards malformed internal capture hints %j', fields => {
    expect(parse({ version: 1, ...fields })).toEqual({
      kind: 'valid', result: { version: 1, action: 'deliver', userSummary: fields.userSummary },
    });
  });

  test('accepts tilde fences with matching closer and strips null optional cross-action fields', () => {
    const tilde = '~~~shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已修复。","needsInfo":null,"deferReason":null,"reviewRisk":null,"topic":null,"splitItems":null,"proofTarget":null}\n~~~';
    expect(parseWorkerProtocol(tilde)).toEqual({
      kind: 'valid', result: { version: 1, action: 'deliver', userSummary: '已修复。' },
    });
    const mismatched = '~~~shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已修复。"}\n```';
    expect(parseWorkerProtocol(mismatched)).toMatchObject({ kind: 'invalid' });
    expect(parse({ version: 1, action: 'needs_info', userSummary: null, needsInfo: { body: '哪个页面？' } })).toMatchObject({
      kind: 'valid', result: { action: 'needs_info', needsInfo: { body: '哪个页面？', quickReplies: [] } },
    });
    expect(parse({ version: 1, action: 'needs_info', needsInfo: null })).toMatchObject({ kind: 'invalid' });
    expect(parse({ version: 1, action: 'deliver', userSummary: '已修复。', splitItems: [] })).toMatchObject({ kind: 'invalid' });
  });

  test('scans review decisions in linear time, rejects conflicting verdicts, and ignores prose objects', () => {
    expect(parseReviewDecision('```json\n{"verdict":"pass"}\n```\n最终结论：{"verdict":"block","reason":"缺少权限校验"}')).toBeNull();
    expect(parseReviewDecision('{"step":1} 结论如下：{"verdict":"block","reason":"缺少租户过滤"} 示例：{"tenantId":1}')).toEqual({
      verdict: 'block', reason: '缺少租户过滤',
    });
    const started = performance.now();
    expect(parseReviewDecision('{'.repeat(3000) + 'a}'.repeat(3000))).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('allows long owner proposals and reports explicit length/empty validation errors', () => {
    const longProposal = '方案详情：' + '详细分析。'.repeat(600);
    expect(parse({ version: 1, action: 'needs_info', needsInfo: { audience: 'owner', body: longProposal } })).toMatchObject({
      kind: 'valid', result: { action: 'needs_info', needsInfo: { audience: 'owner', body: longProposal } },
    });
    expect(parse({ version: 1, action: 'defer', userSummary: '请拍板。', deferReason: longProposal })).toMatchObject({
      kind: 'valid', result: { action: 'defer', deferReason: longProposal },
    });
    const overReporter = parse({ version: 1, action: 'needs_info', needsInfo: { audience: 'reporter', body: 'a'.repeat(4001) } });
    expect(overReporter).toEqual({ kind: 'invalid', reason: 'Invalid needsInfo.body: 4001 chars exceeds limit of 4000' });
    const emptyBody = parse({ version: 1, action: 'needs_info', needsInfo: { body: '   ' } });
    expect(emptyBody).toEqual({ kind: 'invalid', reason: 'Invalid needsInfo.body: cannot be empty' });
  });
});
