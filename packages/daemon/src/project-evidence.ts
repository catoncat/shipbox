import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanOneLine } from './feedback-media';
import { relevance, searchTerms } from './work-order-context';

const run = promisify(execFile);

// Only read immutable Git objects. Never open a working-tree path supplied by a report or model.
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run('git', ['--no-pager', ...args], {
    cwd, timeout: 3500, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

const source = /\.(?:[cm]?[jt]sx?|vue|svelte|css|py|cs|rs|go|rb|java|kt|swift|sql|md)$/i;
const excluded = /(?:^|\/)(?:\.|node_modules\/|(?:dist|build|vendor|fixtures|archive|release-notes|migrations|generated|tests?)\/)|(?:credential|password|secret|private[-_]?key|token|\.min\.|\.spec\.|\.test\.|\.config\.)/i;
const sensitive = /(?:password|authorization|bearer\s|secret|api[_-]?key|private.key|access[_-]?token|:\/\/[^/\s]+@|密码|凭据|\b1\d{10}\b)/i;
const guide = /(?:^|\/)(?:README\.md|nav-catalog\.[jt]s|[^/]+\.guide\.[jt]s)|^docs\//i;

export const isSensitiveLine = (line: string): boolean => sensitive.test(line);

export async function gitBlob(repoRoot: string, sha: string, filePath: string): Promise<string> {
  return git(repoRoot, 'cat-file', 'blob', `${sha}:${filePath}`);
}

export async function gitGrep(repoRoot: string, args: readonly string[]): Promise<string> {
  try {
    return await git(repoRoot, '--literal-pathspecs', 'grep', '--no-textconv', ...args);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return '';
    throw error;
  }
}

export async function projectIndex(repoRoot: string) {
  if ((await git(repoRoot, 'rev-parse', '--show-prefix')).trim()) throw new Error('Expected a project root');
  const sha = (await git(repoRoot, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  const tree = await git(repoRoot, 'ls-tree', '-rlz', sha);
  const files = new Set<string>();
  const groups = new Set<string>();
  const docs: string[] = [];
  for (const row of tree.split('\0')) {
    const entry = /^100(?:644|755) blob [a-f0-9]+ +([0-9]+)\t([^\r\n\t:]+)$/.exec(row);
    if (!entry || Number(entry[1]) > 256 * 1024) continue;
    const file = entry[2]!;
    if (!source.test(file) || excluded.test(file)) continue;
    files.add(file);
    if (guide.test(file)) docs.push(file);
    const folder = file.split('/').slice(0, -1);
    if (folder.length) groups.add(folder.slice(0, /^(?:web|client|packages)\//.test(file) ? 4 : 2).join('/'));
  }
  const overview = files.has('README.md') ? (await git(repoRoot, 'cat-file', 'blob', sha + ':README.md'))
    .split('\n').filter(l => !sensitive.test(l)).join('\n').slice(0, 550) : '';
  const roots = [...new Set([...groups].map(group => group.split('/')[0]))];
  const map = `Project snapshot ${sha.slice(0, 10)} (internal reference only)\n${overview}\nRoots: ${roots.join(', ').slice(0, 350)}\nModules: ${[...groups].join(', ').slice(0, 950)}\nGuides: ${docs.join(', ').slice(0, 850)}`;
  return { sha, repoRoot, files, map };
}

export type ProjectIndex = Awaited<ReturnType<typeof projectIndex>>;

export async function searchProject(index: ProjectIndex, terms: readonly string[], request = '') {
  const words = [...new Set(terms.map(t => cleanOneLine(t, 48)).filter(t => /[\p{L}\p{N}]{2}/u.test(t) && !sensitive.test(t)))].slice(0, 6);
  const query = searchTerms(request);
  const related = [...query].filter(t => !sensitive.test(t) && t.length <= 48).slice(0, 96);
  if ((!words.length && !related.length) || !index.files.size) return [];
  const matches = new Map<string, { score: number; text: string }[]>();
  // Restrict git grep itself to the approved tree, including literal pathspecs for filenames with glob characters.
  const files = [...index.files];
  const batches = [];
  for (let pos = 0; pos < files.length && words.length; pos += 1200) {
    batches.push({ batch: files.slice(pos, pos + 1200).filter(f => !related.length || !guide.test(f)), keys: words });
  }
  if (related.length) batches.push({ batch: files.filter(f => guide.test(f)), keys: [...words, ...related] });
  for (const { batch, keys } of batches) {
    if (!batch.length) continue;
    const found = await gitGrep(index.repoRoot, ['-n', '-I', '-F', '-i', '--full-name', ...keys.flatMap(w => ['-e', w]), index.sha, '--', ...batch]);
    if (!found) continue;
    for (const line of found.split('\n')) {
      const hit = /^([a-f0-9]+):([^:]+):(\d+):(.*)$/.exec(line);
      if (!hit || hit[1] !== index.sha) continue;
      const [, , file, number, raw] = hit;
      if (!file || !raw || !index.files.has(file) || sensitive.test(raw) || raw.length > 1100) continue;
      const lower = raw.toLowerCase();
      const score = words.reduce((sum, w) => lower.includes(w.toLowerCase()) ? sum + Math.min(6, w.length) : sum, 0);
      const rows = matches.get(file) ?? [];
      const overlap = query.size ? relevance(query, lower) : 0;
      if (!score && overlap < 3) continue;
      rows.push({ score: score + Math.min(12, overlap) + (guide.test(file) ? 3 : 0), text: `${file}:${number} ${cleanOneLine(raw, 290)}` });
      matches.set(file, rows);
    }
  }
  const rank = (a: { score: number }, b: { score: number }) => b.score - a.score;
  const hits = [...matches.values()].flatMap(rows => rows.sort(rank).slice(0, 3)).sort(rank).slice(0, 17).map(r => r.text);
  if (query.size) {
    // A decision often follows its problem statement on the next line.
    for (const hit of hits.slice(0, 4)) {
      const match = /^([^:]+\.md):(\d+) /i.exec(hit);
      if (!match || !index.files.has(match[1]!)) continue;
      const next = (await git(index.repoRoot, 'cat-file', 'blob', index.sha + ':' + match[1])).split('\n')[Number(match[2])];
      const label = match[1] + ':' + (Number(match[2]) + 1) + ' ';
      if (next?.trim() && next.length <= 1100 && !sensitive.test(next) && !hits.some(h => h.startsWith(label))) {
        hits.push(label + cleanOneLine(next, 290));
      }
    }
  }
  return hits;
}
