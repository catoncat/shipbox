import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { parseBlocks, safeHref, type Block, type ListItem } from './markdown-parse'
import { Gallery } from './shots'
import type { Shot } from './types'

function parseInline(text: string): JSX.Element[] {
  const nodes: JSX.Element[] = []
  const re = /(`[^`\n]+`|!?\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*))/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const token = match[0]
    if (token.startsWith('`')) {
      nodes.push(<code>{token.slice(1, -1)}</code>)
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const href = safeHref(match[3])
      if (href) {
        const external = /^https?:\/\//i.test(href)
        nodes.push(
          <a href={href} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined}>
            {match[2]}
          </a>,
        )
      } else {
        nodes.push(token)
      }
    } else if (token.startsWith('**')) {
      nodes.push(<strong>{parseInline(token.slice(2, -2))}</strong>)
    } else if (token.startsWith('~~')) {
      nodes.push(<del>{parseInline(token.slice(2, -2))}</del>)
    } else if (match[4] !== undefined) {
      nodes.push(<em>{match[4]}</em>)
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

/** AI 画的方案图单独成一组，点开看大图。 */
const IMAGE_RE = /!\[([^\]\n]*)\]\(([^)\s]+)\)/g
const imagesOf = (lines: string[]): Shot[] => lines.flatMap((l) => [...l.matchAll(IMAGE_RE)].flatMap(([, label = '', src = '']) => { const url = safeHref(src); return url ? [{ url, label, proof: false }] : [] }))

function renderLines(lines: string[]): JSX.Element {
  return <>{lines.map((l, idx) => <>{idx > 0 && <br />}{parseInline(l)}</>)}</>
}

function renderList(ordered: boolean, items: ListItem[]): JSX.Element {
  const nodes = (
    <For each={items} keyed={false}>
      {(item) => (
        <li>
          {renderLines(item().lines)}
          <Show when={item().children}>{(sub) => renderList(sub().ordered, sub().items)}</Show>
        </li>
      )}
    </For>
  )
  return ordered ? <ol>{nodes}</ol> : <ul>{nodes}</ul>
}

const onlyImages = (b: Block | undefined): b is Extract<Block, { kind: 'para' }> => b?.kind === 'para' && b.lines.every((l) => l.includes('![') && !l.replace(IMAGE_RE, '').trim())
/** 连着的几张图并排放，方便对比。 */
const joinImages = (blocks: Block[]) => blocks.reduce<Block[]>((out, b) => {
  const last = out.at(-1)
  if (onlyImages(last) && onlyImages(b)) out[out.length - 1] = { kind: 'para', lines: [...last.lines, ...b.lines] }
  else out.push(b)
  return out
}, [])

export function Markdown(props: { text: string }) {
  const blocks = () => joinImages(parseBlocks(props.text))
  return (
    <div class="md">
      <For each={blocks()}>
        {(cur) => {
          if (cur.kind === 'hr') return <hr />
          if (cur.kind === 'code') {
            return (
              <div class="md-code">
                <Show when={cur.lang}><span class="md-lang">{cur.lang}</span></Show>
                <pre><code>{cur.code}</code></pre>
              </div>
            )
          }
          if (cur.kind === 'table') {
            return (
              <div class="md-table">
                <table>
                  <thead>
                    <tr><For each={cur.headers} keyed={false}>{(cell) => <th>{parseInline(cell())}</th>}</For></tr>
                  </thead>
                  <tbody>
                    <For each={cur.rows} keyed={false}>
                      {(row) => (
                        <tr><For each={row()} keyed={false}>{(cell) => <td>{parseInline(cell())}</td>}</For></tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            )
          }
          if (cur.kind === 'heading') {
            if (cur.level === 3) return <h3>{parseInline(cur.text)}</h3>
            if (cur.level === 4) return <h4>{parseInline(cur.text)}</h4>
            return <h5>{parseInline(cur.text)}</h5>
          }
          if (cur.kind === 'quote') {
            return <blockquote>{renderLines(cur.lines)}</blockquote>
          }
          if (cur.kind === 'list') {
            return renderList(cur.ordered, cur.items)
          }
          const images = imagesOf(cur.lines)
          if (!images.length) return <p>{renderLines(cur.lines)}</p>
          const rest = cur.lines.map((l) => l.replace(IMAGE_RE, '').trim()).filter(Boolean)
          return <>{rest.length > 0 && <p>{renderLines(rest)}</p>}<Gallery shots={images} /></>
        }}
      </For>
    </div>
  )
}
