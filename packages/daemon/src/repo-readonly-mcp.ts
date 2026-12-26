import { cleanOneLine } from './feedback-media';
import { gitBlob, gitGrep, isSensitiveLine, type ProjectIndex } from './project-evidence';

export interface ReadOnlyRepoMcpOptions {
  readonly maxCalls?: number;
  readonly maxResponseBytes?: number;
}

export interface ReadOnlyRepoMcpServer {
  readonly serverName: 'repo_ro';
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly getCallCount: () => number;
  readonly stop: () => void;
}

const DEFAULT_MAX_CALLS = 20;
const DEFAULT_MAX_RESPONSE_BYTES = 12_288;
const MAX_FIND_RESULTS = 50;
const MAX_GREP_MATCHES = 40;
const MAX_READ_LINES = 200;
const DEFAULT_READ_LINES = 120;
const GREP_BATCH_SIZE = 1200;
const MAX_LINE_CHARS = 300;
const SERVER_NAME = 'repo_ro' as const;

const TOOLS = [
  {
    name: 'repo_find',
    description: 'Find committed repository files by case-insensitive glob or substring pattern (max 50 paths).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Substring or glob pattern such as *feedback* or web/src/*.tsx' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'repo_grep',
    description: 'Search literal text (case-insensitive) in committed files with 2 lines of context (max 40 matches).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal search string (not regex)' },
        pathGlob: { type: 'string', description: 'Optional glob/substring filter on file path' },
      },
      required: ['query'],
    },
  },
  {
    name: 'repo_read',
    description: 'Read a line range from one committed repository file (max 200 lines per call).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Exact repository-relative path returned by repo_find/repo_grep' },
        start: { type: 'integer', description: '1-based start line (default 1)' },
        end: { type: 'integer', description: '1-based inclusive end line (default start+119, max 200 lines)' },
      },
      required: ['path'],
    },
  },
] as const;

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\0DOUBLE\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/\0DOUBLE\0/g, '.*');
  return new RegExp(escaped, 'i');
}

function matchPath(filePath: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().replace(/^\/+/, '');
  if (!pattern) return false;
  if (!/[*?]/.test(pattern)) return filePath.toLowerCase().includes(pattern.toLowerCase());
  const re = globToRegExp(pattern);
  if (re.test(filePath)) return true;
  // Also allow matching just the basename when pattern has no slash (e.g. "*feedback*.ts").
  if (!pattern.includes('/')) return re.test(filePath.split('/').at(-1) ?? filePath);
  return false;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const marker = '\n... [truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let end = budget;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8') + marker;
}

function sanitizeLine(raw: string): string {
  return isSensitiveLine(raw) ? '[REDACTED]' : cleanOneLine(raw, MAX_LINE_CHARS);
}

function toolResult(text: string, maxBytes: number, isError = false) {
  return {
    content: [{ type: 'text', text: truncateUtf8(text, maxBytes) }],
    ...(isError ? { isError: true } : {}),
  };
}

function readStr(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function readInt(args: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) return Math.trunc(Number(v));
  }
  return undefined;
}

function runFind(index: ProjectIndex, args: Record<string, unknown>, maxBytes: number) {
  const pattern = readStr(args, ['pattern', 'query', 'glob', 'path']);
  if (!pattern) return toolResult('pattern must be a non-empty string.', maxBytes, true);
  const hits: string[] = [];
  let total = 0;
  for (const file of index.files) {
    if (!matchPath(file, pattern)) continue;
    total++;
    if (hits.length < MAX_FIND_RESULTS) hits.push(file);
  }
  if (!hits.length) return toolResult(`No committed files matched "${pattern}".`, maxBytes);
  const suffix = total > hits.length ? `\n... (${total - hits.length} more matched; narrow pattern)` : '';
  return toolResult(hits.join('\n') + suffix, maxBytes);
}

async function runGrep(index: ProjectIndex, args: Record<string, unknown>, maxBytes: number) {
  const query = readStr(args, ['query', 'pattern', 'text', 'q']);
  const pathGlob = readStr(args, ['pathGlob', 'path_glob', 'path', 'glob', 'dir']);
  if (!query || query.length < 2) return toolResult('query must be at least 2 characters.', maxBytes, true);
  if (isSensitiveLine(query)) return toolResult('query rejected by sensitive content filter.', maxBytes, true);

  const files = [...index.files].filter(file => !pathGlob || matchPath(file, pathGlob));
  if (!files.length) return toolResult(`No committed files matched pathGlob "${pathGlob}".`, maxBytes);

  const linesOut: string[] = [];
  let matchCount = 0;
  let capped = false;
  for (let pos = 0; pos < files.length && !capped; pos += GREP_BATCH_SIZE) {
    const batch = files.slice(pos, pos + GREP_BATCH_SIZE);
    const out = await gitGrep(index.repoRoot, [
      '-n', '-I', '-F', '-i', '-C', '2', '--full-name', '-e', query, index.sha, '--', ...batch,
    ]);
    if (!out) continue;
    for (const rawLine of out.split('\n')) {
      if (!rawLine) continue;
      if (rawLine === '--') {
        if (linesOut.length && linesOut.at(-1) !== '--') linesOut.push('--');
        continue;
      }
      const matchHit = /^([a-f0-9]+):([^:]+):(\d+):(.*)$/.exec(rawLine);
      const ctxHit = !matchHit ? /^([a-f0-9]+):([^-]+)-(\d+)-(.*)$/.exec(rawLine) : null;
      const hit = matchHit ?? ctxHit;
      if (!hit || hit[1] !== index.sha) continue;
      const file = hit[2]!;
      const lineNo = hit[3]!;
      const content = hit[4] ?? '';
      if (!index.files.has(file)) continue;
      const isMatch = Boolean(matchHit);
      if (isMatch) {
        if (matchCount >= MAX_GREP_MATCHES) {
          capped = true;
          break;
        }
        matchCount++;
      }
      const sep = isMatch ? ':' : '-';
      linesOut.push(`${file}${sep}${lineNo} ${sanitizeLine(content)}`);
    }
  }
  if (!matchCount) return toolResult(`No matches for "${query}" in snapshot ${index.sha.slice(0, 10)}.`, maxBytes);
  const note = capped ? `\n... (capped at ${MAX_GREP_MATCHES} matches; narrow query or pathGlob)` : '';
  return toolResult(linesOut.join('\n') + note, maxBytes);
}

async function runRead(index: ProjectIndex, args: Record<string, unknown>, maxBytes: number) {
  const filePath = readStr(args, ['path', 'file', 'filePath', 'file_path']).replace(/^\.\//, '');
  if (!filePath || !index.files.has(filePath)) {
    return toolResult(`File "${filePath}" is not in committed snapshot ${index.sha.slice(0, 10)} or is excluded.`, maxBytes, true);
  }
  const content = await gitBlob(index.repoRoot, index.sha, filePath);
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  const rawStart = readInt(args, ['start', 'startLine', 'start_line', 'fromLine', 'from']) ?? 1;
  const start = Math.max(1, Math.min(totalLines, rawStart));
  const defaultEnd = start + DEFAULT_READ_LINES - 1;
  const rawEnd = readInt(args, ['end', 'endLine', 'end_line', 'toLine', 'to']) ?? defaultEnd;
  const end = Math.max(start, Math.min(totalLines, rawEnd, start + MAX_READ_LINES - 1));
  const body = lines
    .slice(start - 1, end)
    .map((line, i) => `L${start + i}: ${isSensitiveLine(line) ? '[REDACTED]' : line}`)
    .join('\n');
  const nextHint = end < totalLines ? ` （后续行请传 start=${end + 1}, end=${Math.min(totalLines, end + 150)}）` : '';
  const header = `${filePath} (lines ${start}-${end} of ${totalLines}, snapshot ${index.sha.slice(0, 10)})${nextHint}`;
  return toolResult(`${header}\n${body}`, maxBytes);
}

export function startReadOnlyRepoMcp(index: ProjectIndex, opts: ReadOnlyRepoMcpOptions = {}): ReadOnlyRepoMcpServer {
  const maxCalls = opts.maxCalls ?? DEFAULT_MAX_CALLS;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const token = crypto.randomUUID();
  const expectedAuth = `Bearer ${token}`;
  let calls = 0;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.headers.get('authorization') !== expectedAuth) {
        return new Response('unauthorized', { status: 401 });
      }
      const raw = await req.text();
      if (!raw.trim()) return new Response(null, { status: 202 });
      let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const method = msg.method ?? '';
      if (method.startsWith('notifications/')) return new Response(null, { status: 202 });
      if (method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: msg.id ?? null,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: '0.1.0' },
          },
        });
      }
      if (method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { tools: TOOLS } });
      }
      if (method === 'tools/call') {
        const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const args = (msg.params?.arguments && typeof msg.params.arguments === 'object')
          ? msg.params.arguments as Record<string, unknown>
          : {};
        if (calls >= maxCalls) {
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: toolResult(`Tool budget exhausted (${maxCalls}/${maxCalls}). Stop calling tools and produce your final answer now.`, maxBytes, true),
          });
        }
        calls++;
        try {
          const result = name === 'repo_find'
            ? runFind(index, args, maxBytes)
            : name === 'repo_grep'
              ? await runGrep(index, args, maxBytes)
              : name === 'repo_read'
                ? await runRead(index, args, maxBytes)
                : toolResult(`Unknown read-only tool: ${name}`, maxBytes, true);
          return Response.json({ jsonrpc: '2.0', id: msg.id ?? null, result });
        } catch (err) {
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: toolResult(`Tool error: ${err instanceof Error ? err.message : String(err)}`, maxBytes, true),
          });
        }
      }
      return Response.json({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: `Unsupported method: ${method}` } });
    },
  });

  return {
    serverName: SERVER_NAME,
    url: `http://127.0.0.1:${server.port}/mcp`,
    headers: [{ name: 'Authorization', value: expectedAuth }],
    getCallCount: () => calls,
    stop: () => { server.stop(true); },
  };
}

const CITATION_RE = /(?<![:/A-Za-z0-9_.-])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+):(\d+)(?:-\d+)?/g;

export async function verifyFileCitations(
  index: ProjectIndex,
  text: string,
): Promise<{
  readonly text: string;
  readonly total: number;
  readonly verified: number;
  readonly removed: readonly string[];
  readonly files: readonly string[];
}> {
  const lineCounts = new Map<string, number | null>();
  const matches = [...text.matchAll(CITATION_RE)];
  const removed: string[] = [];
  const verifiedFiles = new Set<string>();
  const uniqueChecked = new Map<string, boolean>();

  for (const m of matches) {
    const file = m[1]!;
    const line = Number(m[2]);
    const ref = `${file}:${m[2]}`;
    if (uniqueChecked.has(ref)) continue;
    let lineCount = lineCounts.get(file);
    if (lineCount === undefined) {
      if (!index.files.has(file)) {
        lineCount = null;
      } else {
        try {
          const blob = await gitBlob(index.repoRoot, index.sha, file);
          lineCount = blob.split(/\r?\n/).length;
        } catch {
          lineCount = null;
        }
      }
      lineCounts.set(file, lineCount);
    }
    const valid = lineCount !== null && line >= 1 && line <= lineCount;
    uniqueChecked.set(ref, valid);
    if (valid) verifiedFiles.add(file);
    else removed.push(ref);
  }

  let cleaned = text;
  if (removed.length > 0) {
    cleaned = text.replace(CITATION_RE, (full, file: string, lineStr: string) => {
      const ref = `${file}:${lineStr}`;
      return uniqueChecked.get(ref) === false ? '（已移除未核实引用）' : full;
    });
    cleaned += `\n\n> 注：已自动移除 ${removed.length} 处未在快照 ${index.sha.slice(0, 10)} 核实的路径/行号引用。`;
  }

  const total = uniqueChecked.size;
  const verified = total - removed.length;
  return { text: cleaned, total, verified, removed, files: [...verifiedFiles] };
}
