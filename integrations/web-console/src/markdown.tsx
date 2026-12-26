import { For } from 'solid-js'
import type { JSX } from '@solidjs/web'

type Block =
  | { kind: 'heading'; level: 3 | 4; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'para'; lines: string[] }

function parseInline(text: string): JSX.Element[] {
  const nodes: JSX.Element[] = []
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const token = match[0]
    if (token.startsWith('`')) {
      nodes.push(<code>{token.slice(1, -1)}</code>)
    } else {
      nodes.push(<strong>{token.slice(2, -2)}</strong>)
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function parseBlocks(raw: string): Block[] {
  const blocks: Block[] = []
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed) { i++; continue }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      i++
      continue
    }
    const h = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (h) {
      blocks.push({ kind: 'heading', level: h[1]!.length <= 3 ? 3 : 4, text: h[2]!.trim() })
      i++
      continue
    }
    if (trimmed.startsWith('>')) {
      const qLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ kind: 'quote', lines: qLines })
      continue
    }
    const ul = /^[-*•]\s+(.+)$/.exec(trimmed)
    const ol = /^\d+[.)、]\s+(.+)$/.exec(trimmed)
    if (ul || ol) {
      const ordered = Boolean(ol)
      const items: string[] = []
      while (i < lines.length) {
        const cur = lines[i]!
        const t = cur.trim()
        if (!t) break
        const m = ordered ? /^\d+[.)、]\s+(.+)$/.exec(t) : /^[-*•]\s+(.+)$/.exec(t)
        if (m) {
          items.push(m[1]!.trim())
          i++
          continue
        }
        // Append wrapped or indented continuation lines to the current item.
        if (items.length && (/^\s{2,}/.test(cur) || (!/^(#{1,6}\s|---|>|\d+[.)、]\s|[-*•]\s)/.test(t)))) {
          items[items.length - 1] += '\n' + t
          i++
          continue
        }
        break
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }
    const pLines: string[] = []
    while (i < lines.length) {
      const t = lines[i]!.trim()
      if (!t || /^(?:-{3,}|\*{3,}|_{3,})$/.test(t) || /^#{1,6}\s+/.test(t) || t.startsWith('>') || /^[-*•]\s+/.test(t) || /^\d+[.)、]\s+/.test(t)) {
        break
      }
      pLines.push(t)
      i++
    }
    if (pLines.length) blocks.push({ kind: 'para', lines: pLines })
  }
  return blocks
}

export function Markdown(props: { text: string }) {
  const blocks = () => parseBlocks(props.text)
  return (
    <div class="md">
      <For each={blocks()} keyed={false}>
        {(b) => {
          const cur = b()
          if (cur.kind === 'hr') return <hr />
          if (cur.kind === 'heading') {
            return cur.level === 3 ? <h3>{parseInline(cur.text)}</h3> : <h4>{parseInline(cur.text)}</h4>
          }
          if (cur.kind === 'quote') {
            return <blockquote>{cur.lines.map((l, idx) => <>{idx > 0 && <br />}{parseInline(l)}</>)}</blockquote>
          }
          if (cur.kind === 'list') {
            const items = <For each={cur.items} keyed={false}>{(item) => <li>{item().split('\n').map((l, idx) => <>{idx > 0 && <br />}{parseInline(l)}</>)}</li>}</For>
            return cur.ordered ? <ol>{items}</ol> : <ul>{items}</ul>
          }
          return <p>{cur.lines.map((l, idx) => <>{idx > 0 && <br />}{parseInline(l)}</>)}</p>
        }}
      </For>
    </div>
  )
}
