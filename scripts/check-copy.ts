// Checks the text on the web console against its glossary. Comments and regular expressions are not text on the page.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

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
  for (const { word, use } of banned) if (text.includes(word)) errors.push(`${at}: 「${text}」 uses 「${word}」, the glossary says 「${use}」`);
  if (text.includes('。')) errors.push(`${at}: 「${text}」 is a full sentence, use one phrase`);
  if (length > LIMIT) errors.push(`${at}: 「${text}」 is longer than ${LIMIT} Chinese characters`);
}

for (const path of new Bun.Glob(root + 'src/**/*.{ts,tsx}').scanSync('.')) {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      check(node.text.trim(), `${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}
const manifest = JSON.parse(readFileSync(root + 'public/manifest.webmanifest', 'utf8')) as { description: string };
check(manifest.description, root + 'public/manifest.webmanifest');

if (errors.length) throw new Error(errors.join('\n'));
console.log(banned.length, 'avoided terms checked in the web console');
