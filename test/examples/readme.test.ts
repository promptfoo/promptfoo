import fs from 'node:fs';
import path from 'node:path';

import { globSync } from 'glob/raw';
import { expect, it } from 'vitest';

const examplesDir = path.resolve(__dirname, '../../examples');
const readmes = globSync('**/README.md', { cwd: examplesDir, ignore: ['**/node_modules/**'] });

// Generated files and illustrative references in installation instructions.
const illustrativeFiles = new Set([
  'output.json',
  'output.csv',
  'output.yaml',
  'results.json',
  'redteam.yaml',
  'package.json',
  'package-lock.json',
  'requirements.txt',
  'tsconfig.json',
]);

function checkReadme(file: string) {
  const content = fs.readFileSync(path.join(examplesDir, file), 'utf8');
  const name = path.dirname(file).split(path.sep).join('/');
  const dir = path.join(examplesDir, name);
  const problems: string[] = [];

  const lines = content.split('\n');
  const title = lines[0].trim();
  const prefix = `# ${name === '.' ? 'examples' : name} `;
  if (!title.startsWith(prefix) || !/^\(.+\)$/.test(title.slice(prefix.length))) {
    problems.push(`Expected first line "${prefix}(Human Readable Name)"`);
  }

  let inFence = false;
  let headings = 0;
  let hasSection = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      if (!inFence && line === '```') {
        problems.push(`Code block missing language at line ${index + 1}`);
      }
      inFence = !inFence;
    } else if (!inFence) {
      if (line.startsWith('# ')) {
        headings++;
      }
      if (line.startsWith('## ')) {
        hasSection = true;
      }
    }
  }
  if (headings !== 1) {
    problems.push(`Expected one H1, found ${headings}`);
  }
  if (globSync('promptfooconfig.*', { cwd: dir }).length) {
    const init = `npx promptfoo@latest init --example ${name}`;
    if (!content.includes(init)) {
      problems.push(`Missing command "${init}"`);
    }
    if (!hasSection) {
      problems.push('Missing H2 section');
    }
  }

  return [...problems, ...checkReferences(dir, content)];
}

function checkReferences(dir: string, content: string) {
  const problems: string[] = [];
  const subdirs = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules');
  const prose = content.replace(/```[\s\S]*?```/g, '');
  const reference = /`(\w[\w.-]*\.(?:yaml|yml|json|js|ts|py|txt|csv|xlsx))`/g;
  const searchDirs = [dir, ...subdirs.map((sub) => path.join(dir, sub.name))];
  for (const [, filename] of prose.matchAll(reference)) {
    if (
      !illustrativeFiles.has(filename) &&
      !searchDirs.some((d) => fs.existsSync(path.join(d, filename)))
    ) {
      problems.push(`Referenced file missing: ${filename}`);
    }
  }
  for (const { name: sub } of subdirs) {
    if (
      dir !== examplesDir &&
      fs.existsSync(path.join(dir, sub, 'README.md')) &&
      !content.includes(sub)
    ) {
      problems.push(`Sub-example missing from README: ${sub}`);
    }
  }
  return problems;
}

it('discovers the example READMEs', () => {
  expect(readmes.length).toBeGreaterThan(200);
});

it.each(readmes)('%s follows example documentation standards', (file) => {
  expect(checkReadme(file)).toEqual([]);
});
