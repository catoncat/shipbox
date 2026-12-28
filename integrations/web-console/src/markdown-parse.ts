export type ListItem = {
  lines: string[]
  children?: { ordered: boolean; items: ListItem[] }
}

export type Block =
  | { kind: 'heading'; level: 3 | 4 | 5; text: string }
  | { kind: 'hr' }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: ListItem[] }
  | { kind: 'para'; lines: string[] }

const FENCE_RE = /^(`{3,}|~{3,})([a-zA-Z0-9_+#.-]*)\s*$/
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})$/
const HEADING_RE = /^(#{1,6})\s+(.+)$/
const UL_RE = /^(\s*)[-*•]\s+(.+)$/
const OL_RE = /^(\s*)\d+[.)、]\s+(.+)$/
const TABLE_SEP_RE = /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/

export function safeHref(raw: string): string | undefined {
  const url = raw.trim()
  if (/^https?:\/\//i.test(url) || url.startsWith('/')) return url
  return undefined
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false
  const head = lines[idx]!.trim()
  const sep = lines[idx + 1]!.trim()
  return head.includes('|') && TABLE_SEP_RE.test(sep)
}

function isBlockStart(lines: string[], idx: number): boolean {
  const t = lines[idx]!.trim()
  if (!t) return true
  return (
    FENCE_RE.test(t)
    || HR_RE.test(t)
    || HEADING_RE.test(t)
    || t.startsWith('>')
    || UL_RE.test(lines[idx]!)
    || OL_RE.test(lines[idx]!)
    || isTableStart(lines, idx)
  )
}

function indentWidth(raw: string): number {
  let width = 0
  for (const ch of raw) {
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 2
    else break
  }
  return width
}

function matchListLine(line: string): { indent: number; ordered: boolean; text: string } | undefined {
  const ul = UL_RE.exec(line)
  if (ul) return { indent: indentWidth(ul[1]!), ordered: false, text: ul[2]!.trim() }
  const ol = OL_RE.exec(line)
  if (ol) return { indent: indentWidth(ol[1]!), ordered: true, text: ol[2]!.trim() }
  return undefined
}

function parseList(lines: string[], start: number, baseIndent: number, ordered: boolean): { items: ListItem[]; next: number } {
  const items: ListItem[] = []
  let i = start
  while (i < lines.length) {
    const cur = lines[i]!
    const trimmed = cur.trim()
    if (!trimmed) break
    const m = matchListLine(cur)
    if (m) {
      if (m.indent < baseIndent) break
      if (m.indent === baseIndent) {
        if (m.ordered !== ordered) break
        items.push({ lines: [m.text] })
        i++
        continue
      }
      if (items.length) {
        const sub = parseList(lines, i, m.indent, m.ordered)
        items[items.length - 1]!.children = { ordered: m.ordered, items: sub.items }
        i = sub.next
        continue
      }
      break
    }
    if (items.length && !FENCE_RE.test(trimmed) && !HR_RE.test(trimmed) && !HEADING_RE.test(trimmed) && !trimmed.startsWith('>') && !isTableStart(lines, i)) {
      items[items.length - 1]!.lines.push(trimmed)
      i++
      continue
    }
    break
  }
  return { items, next: i }
}

export function parseBlocks(raw: string): Block[] {
  const blocks: Block[] = []
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed) { i++; continue }

    const fence = FENCE_RE.exec(trimmed)
    if (fence) {
      const marker = fence[1]![0]!
      const minLen = fence[1]!.length
      const lang = fence[2]!.trim()
      const codeLines: string[] = []
      i++
      while (i < lines.length) {
        const end = lines[i]!.trim()
        if (end.length >= minLen && end.split('').every((ch) => ch === marker)) {
          i++
          break
        }
        codeLines.push(lines[i]!)
        i++
      }
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    if (HR_RE.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      i++
      continue
    }

    const h = HEADING_RE.exec(trimmed)
    if (h) {
      const depth = h[1]!.length
      const level: 3 | 4 | 5 = depth <= 2 ? 3 : depth === 3 ? 4 : 5
      blocks.push({ kind: 'heading', level, text: h[2]!.trim() })
      i++
      continue
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]!)
      i += 2
      const rows: string[][] = []
      while (i < lines.length) {
        const t = lines[i]!.trim()
        if (!t || !t.includes('|')) break
        rows.push(splitTableRow(t))
        i++
      }
      blocks.push({ kind: 'table', headers, rows })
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

    const listMatch = matchListLine(line)
    if (listMatch) {
      const parsed = parseList(lines, i, listMatch.indent, listMatch.ordered)
      blocks.push({ kind: 'list', ordered: listMatch.ordered, items: parsed.items })
      i = parsed.next
      continue
    }

    const pLines: string[] = []
    while (i < lines.length && !isBlockStart(lines, i)) {
      pLines.push(lines[i]!.trim())
      i++
    }
    if (pLines.length) blocks.push({ kind: 'para', lines: pLines })
  }
  return blocks
}
