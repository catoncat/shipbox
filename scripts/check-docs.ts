import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { TriageEngine } from '../packages/daemon/src/types';

const read = (path: string) => readFileSync(path, 'utf8');
const errors: string[] = [];
const reference = read('docs/api-reference.md');
const documented = new Set<string>();
for (const row of reference.split('\n')) {
  const path = row.match(/^\| ([^|]+)\| `(\/[^`?]*)/);
  if (!path) continue;
  for (const [, method] of path[1]!.matchAll(/`(GET|POST|PATCH|PUT|DELETE)`/g)) {
    documented.add(method + ' ' + path[2]);
  }
}
const routes = new Set<string>();
for (const file of new Bun.Glob('packages/{server,daemon}/src/*.ts').scanSync('.')) {
  for (const [, method, path] of read(file).matchAll(/\bapp\.(get|post|patch|put|delete)\(\s*['"]([^'"]+)['"]/g)) {
    routes.add(method!.toUpperCase() + ' ' + path);
  }
}
function compare(label: string, actual: Set<string>, listed: Set<string>) {
  for (const item of actual) if (!listed.has(item)) errors.push(label + ' missing from docs: ' + item);
  for (const item of listed) if (!actual.has(item)) errors.push(label + ' removed or renamed: ' + item);
}
compare('HTTP route', routes, documented);

// tools/list returns the published schema without making an inbox request.
const request = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const result = Bun.spawnSync([process.execPath, 'packages/cli/src/main.ts', 'mcp'], {
  stdin: Buffer.from(JSON.stringify(request) + '\n'),
});
if (!result.success) throw new Error('Could not list MCP tools');
type Tool = { name: string; inputSchema: { required?: string[]; properties: Record<string, unknown> } };
const tools: Tool[] = JSON.parse(result.stdout.toString()).result.tools;
const rows = new Map([...reference.matchAll(/^\| `([a-z_]+)` \| [^|]+\| (.+) \|$/gm)].map(m => [m[1]!, m[2]!]));
compare('MCP tool', new Set(tools.map(t => t.name)), new Set(rows.keys()));
for (const { name, inputSchema } of tools) {
  const keys = [...(rows.get(name) ?? '').matchAll(/`(\w+)(\??)`/g)].map(m => m[1]! + m[2]);
  for (const key of keys) if (!(key.replace(/\?$/, '') in inputSchema.properties)) errors.push(name + ': unknown argument ' + key);
  for (const key of inputSchema.required ?? []) if (!keys.includes(key)) errors.push(name + ': missing required argument ' + key);
}

const engines: Record<TriageEngine, true> = { heuristic: true, runner: true, 'agy-acp': true };
for (const pattern of ['*.md', 'docs/**/*.md', 'skills/**/*.md', 'dashboards/*.md']) {
  for (const file of new Bun.Glob(pattern).scanSync('.')) {
    const body = read(file);
    for (const [, link] of body.matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)) {
      if (!existsSync(resolve(dirname(file), link!))) errors.push(file + ': broken link ' + link);
    }
    for (const [, engine] of body.matchAll(/--engine\s+([\w-]+)/g)) {
      if (!Object.hasOwn(engines, engine!)) errors.push(file + ': invalid engine ' + engine);
    }
  }
}
const skills = [...new Bun.Glob('skills/*/SKILL.md').scanSync('.')];
for (const file of skills) {
  const metadata = Bun.YAML.parse(read(file).split('---')[1]!) as { name: string; description: string };
  if (metadata.name !== file.split('/')[1] || !metadata.description || !read('skills/README.md').includes(file.slice(7))) {
    errors.push(file + ': check name, description and skills index');
  }
}
if (errors.length) throw new Error(errors.join('\n'));
console.log(routes.size, 'HTTP routes,', tools.length, 'MCP tools,', skills.length, 'skills and local links checked');
