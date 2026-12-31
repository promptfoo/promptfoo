// Use the isolated formatter's Markdown parser for reference links, titles, code and nested labels.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const plugin = resolve(process.argv[2], 'node_modules/prettier/plugins/markdown.mjs');
const { parsers } = await import(pathToFileURL(plugin));
const root = await parsers.markdown.parse(readFileSync(0, 'utf8'));
const urls = [];
const html = [];
const text = [];
let inAnchor = false;
const used = new Set();
const definitions = new Map();

function visit(node, inLink = false) {
  if (node.type === 'link' || node.type === 'image') {
    urls.push(node.url);
    inLink = true;
  } else if (node.type === 'linkReference' || node.type === 'imageReference') {
    used.add(node.identifier);
    inLink = true;
  } else if (node.type === 'definition' && !definitions.has(node.identifier)) {
    definitions.set(node.identifier, node.url);
  } else if (node.type === 'html') {
    html.push(node.value);
    // Markdown emits the tags and the visible label of an inline anchor separately.
    if (/^<a\s[^>]*>$/i.test(node.value)) {
      inAnchor = true;
    }
    if (/^<\/a\s*>$/i.test(node.value)) {
      inAnchor = false;
    }
  } else if (node.type === 'text' && !inLink && !inAnchor) {
    text.push(node.value);
  }
  node.children?.forEach((child) => visit(child, inLink));
}

visit(root);
for (const id of used) {
  if (definitions.has(id)) {
    urls.push(definitions.get(id));
  }
}
process.stdout.write(JSON.stringify({ urls, html, text: text.join('\n') }));
