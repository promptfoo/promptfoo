import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

it('uses var() around CSS custom properties in Tailwind arbitrary values', () => {
  const cwd = path.resolve(import.meta.dirname, '..');
  const files = globSync('**/*.{ts,tsx}', { cwd, exclude: ['**/*.test.*', '**/node_modules/**'] });
  expect(files).toContain('App.tsx');

  const invalid: string[] = [];
  for (const file of files) {
    const lines = readFileSync(path.join(cwd, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (line.includes('className') && /(?<!var\()\[--[\w-]+\]/.test(line)) {
        invalid.push(`${file}:${index + 1} ${line.trim()}`);
      }
    });
  }
  expect(
    invalid,
    'Use h-[var(--height)] or h-(--height) for a CSS variable\n' + invalid.join('\n'),
  ).toEqual([]);
});
