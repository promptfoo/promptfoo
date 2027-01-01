import { expect, it } from 'vitest';
import { extractMarkdownImageSources } from './EvalOutputCell.utils';

it('extracts markdown image URLs containing balanced parentheses', () => {
  const markdown = '![Alt](https://example.com/render_(preview).png)';
  const sources = extractMarkdownImageSources(markdown);
  expect(sources).toEqual(['https://example.com/render_(preview).png']);
});

it('extracts reference-style markdown images', () => {
  const markdown = '![Alt][preview]\n\n[preview]: https://example.com/reference.png';
  const sources = extractMarkdownImageSources(markdown);
  expect(sources).toEqual(['https://example.com/reference.png']);
});

it('ignores image syntax rendered as an indented code block', () => {
  const sources = extractMarkdownImageSources('    ![Alt](https://example.com/code.png)');
  expect(sources).toEqual([]);
});
it('deduplicates images and ignores HTML', () => {
  expect(extractMarkdownImageSources('![a](x.png) ![b](x.png) <img src="y.png">')).toEqual([
    'x.png',
  ]);
});
