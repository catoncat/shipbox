import { describe, expect, test } from 'bun:test'
import { parseBlocks } from '../src/markdown-parse'

describe('markdown parseBlocks', () => {
  test('parses fenced code blocks with language and preserves inner lines', () => {
    const blocks = parseBlocks([
      '先看这段代码：',
      '```ts',
      'const x = 1',
      '// # not a heading',
      '- not a list',
      '```',
      '完成。',
    ].join('\n'))

    expect(blocks).toEqual([
      { kind: 'para', lines: ['先看这段代码：'] },
      { kind: 'code', lang: 'ts', code: 'const x = 1\n// # not a heading\n- not a list' },
      { kind: 'para', lines: ['完成。'] },
    ])
  })

  test('parses nested unordered and ordered lists', () => {
    const blocks = parseBlocks([
      '1. 第一步',
      '  - 子项 A',
      '  - 子项 B',
      '2. 第二步',
    ].join('\n'))

    expect(blocks).toEqual([
      {
        kind: 'list',
        ordered: true,
        items: [
          {
            lines: ['第一步'],
            children: {
              ordered: false,
              items: [{ lines: ['子项 A'] }, { lines: ['子项 B'] }],
            },
          },
          { lines: ['第二步'] },
        ],
      },
    ])
  })

  test('parses pipe tables, headings, quotes, and rules', () => {
    const blocks = parseBlocks([
      '## 对比',
      '| 维度 | 改动前 | 改动后 |',
      '| --- | --- | --- |',
      '| 代码块 | 原样输出 | 独立滚动 |',
      '',
      '> 引用说明',
      '---',
    ].join('\n'))

    expect(blocks).toEqual([
      { kind: 'heading', level: 3, text: '对比' },
      {
        kind: 'table',
        headers: ['维度', '改动前', '改动后'],
        rows: [['代码块', '原样输出', '独立滚动']],
      },
      { kind: 'quote', lines: ['引用说明'] },
      { kind: 'hr' },
    ])
  })
})
