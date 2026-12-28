import { expect, test } from 'bun:test';
import { systemToEnglish } from '../src/en-system';

test('stored daemon sentences read as English, also when several are joined', () => {
  expect(systemToEnglish('部署命令 `bun run sync` 执行失败 (exit 1)（合并提交 30eebec 已推送至 origin/main，修复后可重试部署）'))
    .toBe('Deploy command `bun run sync` failed (exit 1) (merge commit 30eebec is on origin/main, deploy again after a fix)');
  expect(systemToEnglish('Rex 接管窗口已关闭，请恢复接管或确认交还自动开发。')).toBe('Rex takeover window closed. Take over again or hand back to AI.');
  expect(systemToEnglish('正在核查你反馈的问题，有进展会在这里更新。')).toBe('Your report is being investigated. Updates will appear here.');
});

test('what a person or an agent wrote stays as it is', () => {
  const written = '保存按钮没反应，点了三次。\n「金额」也不对（应为 ¥20）';
  expect(systemToEnglish(written)).toBe(written);
  expect(systemToEnglish(`高风险语义审查拦截，待人工复核：${written}`)).toBe(`The high-risk review blocked this change: ${written}`);
});
