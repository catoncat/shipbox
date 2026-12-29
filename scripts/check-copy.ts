// Checks the text on the web console against its glossary and its English table. Comments and regular expressions are not text on the page.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { en } from '../integrations/web-console/src/en';
import { system, systemToEnglish } from '../integrations/web-console/src/en-system';

const root = 'integrations/web-console/';
const LIMIT = 30;
const rows = [...readFileSync(root + 'GLOSSARY.md', 'utf8').matchAll(/^\| ([^|]+) \| [^|]+ \| ([^|]+) \|$/gm)].slice(1);
const banned = rows.flatMap(([, use, avoid]) => avoid!.split('、').map(word => ({ word: word.trim(), use: use! }))).filter(({ word }) => !/^-+$/.test(word));
if (!banned.length) throw new Error('No terms found in ' + root + 'GLOSSARY.md');

const errors: string[] = [];
const han = /[一-鿿]/g;
function check(text: string, at: string) {
  const length = text.match(han)?.length ?? 0;
  if (!length) return;
  // A word may be the name of one thing and nothing else, such as 「你」 for the sender of a message.
  for (const { word, use } of banned) if (text.includes(word) && text !== use.trim()) errors.push(`${at}: 「${text}」 uses 「${word}」, the glossary says 「${use}」`);
  if (text.includes('。')) errors.push(`${at}: 「${text}」 is a full sentence, use one phrase`);
  if (length > LIMIT) errors.push(`${at}: 「${text}」 is longer than ${LIMIT} Chinese characters`);
}

/** The text of a template with its values as {0}, {1}, which is also its key in the English table. */
const keyOf = (node: ts.TemplateLiteral) => ts.isTemplateExpression(node) ? node.templateSpans.reduce((all, span, i) => `${all}{${i}}${span.literal.text}`, node.head.text) : node.text;
const parse = (path: string) => ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
const lineOf = (file: ts.SourceFile, node: ts.Node) => `${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`;

/** A language is always named in itself. */
const used = new Set(['中文']);
const table: Readonly<Record<string, string>> = en;
for (const path of new Bun.Glob(root + 'src/**/*.{ts,tsx}').scanSync('.')) {
  if (/\/en(-system)?\.ts$/.test(path)) continue;
  const file = parse(path);
  const visit = (node: ts.Node) => {
    const wrapped = ts.isTaggedTemplateExpression(node) && node.tag.getText(file) === 'tr';
    const text = wrapped ? keyOf(node.template) : ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text.trim() : '';
    if (text) {
      const at = lineOf(file, node);
      check(text, at);
      if (wrapped || text.match(han)) {
        if (!used.has(text) && !(text in table)) errors.push(`${at}: 「${text}」 has no English in ${root}src/en.ts`);
        used.add(text);
      }
    }
    if (!wrapped) ts.forEachChild(node, visit);
    else if (ts.isTemplateExpression(node.template)) node.template.templateSpans.forEach(span => visit(span.expression));
  };
  visit(file);
}
const manifest = JSON.parse(readFileSync(root + 'public/manifest.webmanifest', 'utf8')) as { description: string };
check(manifest.description, root + 'public/manifest.webmanifest');

const holes = (text: string) => [...new Set([...text.matchAll(/\{(\d+)/g)].map(m => m[1]))].sort().join();
for (const [key, english] of Object.entries(table)) {
  if (!used.has(key)) errors.push(`${root}src/en.ts: 「${key}」 is not used`);
  if (holes(key) !== holes(english) || english.match(han)) errors.push(`${root}src/en.ts: 「${key}」 and "${english}" do not match`);
}

// What the daemon stores or answers in Chinese. Its codes have their own names in words.ts, the rest is shown through en-system.ts.
const named = readFileSync(root + 'src/words.ts', 'utf8');
let source = '';
for (const path of new Bun.Glob('packages/{core,daemon}/src/**/*.ts').scanSync('.')) {
  source += readFileSync(path, 'utf8');
  if (!path.includes('daemon')) continue;
  const file = parse(path);
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && node.expression.getText(file) === 'HttpApiError') {
      const [, code, message] = node.arguments ?? [];
      const text = message && (ts.isTemplateLiteral(message) ? keyOf(message) : ts.isStringLiteralLike(message) ? message.text : '');
      const known = code && ts.isStringLiteralLike(code) && new RegExp(`\\b${code.text}: `).test(named);
      if (text && !known && systemToEnglish(text.replace(/\{\d+\}/g, 'x')).match(han)) errors.push(`${lineOf(file, node)}: 「${text}」 has no English in ${root}src/en-system.ts`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}
for (const [stored, english] of Object.entries<string>(system)) {
  if (stored.match(/[一-鿿]+/g)?.some(part => !source.includes(part))) errors.push(`${root}src/en-system.ts: 「${stored}」 is no longer in the daemon`);
  if (/^\{|\}$/.test(stored) || holes(stored) !== holes(english) || english.match(han)) errors.push(`${root}src/en-system.ts: 「${stored}」 and "${english}" do not match`);
}

if (errors.length) throw new Error(errors.join('\n'));
console.log(banned.length, 'avoided terms and', Object.keys(table).length + Object.keys(system).length, 'English texts checked in the web console');
