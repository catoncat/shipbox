import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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

export async function projectIndex(repoRoot: string, ref = 'HEAD') {
  if ((await git(repoRoot, 'rev-parse', '--show-prefix')).trim()) throw new Error('Expected a project root');
  const sha = (await git(repoRoot, 'rev-parse', '--verify', `${ref}^{commit}`)).trim();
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
