import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { parseBlocks, safeHref, type ListItem } from './markdown-parse'

function parseInline(text: string): JSX.Element[] {
  const nodes: JSX.Element[] = []
  const re = /(`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*))/g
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
      nodes.push(<strong>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('~~')) {
      nodes.push(<del>{token.slice(2, -2)}</del>)
    } else if (match[4] !== undefined) {
      nodes.push(<em>{match[4]}</em>)
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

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

export function Markdown(props: { text: string }) {
  const blocks = () => parseBlocks(props.text)
  return (
    <div class="md">
      <For each={blocks()} keyed={false}>
        {(b) => {
          const cur = b()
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
          return <p>{renderLines(cur.lines)}</p>
        }}
      </For>
    </div>
  )
}
