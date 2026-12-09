import { createRequire } from 'node:module';

import { expect, it } from 'vitest';
import config from '../../docusaurus.config';
import type { UserThemeConfig } from '@docusaurus/theme-mermaid';
import type { DOMPurify } from 'dompurify';

const require = createRequire(import.meta.url);
const themeRequire = createRequire(require.resolve('@docusaurus/theme-mermaid'));
const renderer = themeRequire.resolve('mermaid');

it('renders formatted labels without executable handlers or links in docs diagrams', async () => {
  const { default: mermaid } = await import(renderer);
  const { options } = (config.themeConfig as UserThemeConfig).mermaid!;
  mermaid.initialize(options);

  // jsdom cannot measure SVG labels for the layout engine.
  Object.defineProperty(SVGElement.prototype, 'getBBox', {
    configurable: true,
    value: () => new DOMRect(0, 0, 10, 10),
  });
  try {
    const { svg } = await mermaid.render(
      'docs-diagram',
      `flowchart LR
      A["<b onmouseover='alert(1)'>review</b>"] --> B["read"]
      click B "javascript:alert(1)"`,
    );
    const diagram = document.createElement('div');
    diagram.innerHTML = svg;
    expect(diagram.querySelector('b')).toHaveTextContent('review');
    expect(diagram.querySelector('[onmouseover]')).toBeNull();
    expect(diagram.querySelector('[href^="javascript:" i], [*|href^="javascript:" i]')).toBeNull();
  } finally {
    Reflect.deleteProperty(SVGElement.prototype, 'getBBox');
  }
});

it('removes template expressions reconstructed after HTML reparsing', () => {
  const purify: DOMPurify = createRequire(renderer)('dompurify')(window);
  const dirty = '<p>safe prefix</p><form><div>{</form><form>{x}</form>}<p>safe suffix</p>';
  const reparsed = document.createElement('div');
  reparsed.innerHTML = purify.sanitize(dirty, { SAFE_FOR_TEMPLATES: true });

  expect(reparsed.textContent).not.toMatch(/\{\{|\}\}/);
  expect(reparsed.textContent).toContain('safe prefix');
  expect(reparsed.textContent).toContain('safe suffix');
});

// Guard the resolved sanitizer's SVG animation fix when refreshing nested dependencies.
it('keeps harmless animation targets but removes animated links in XHTML', () => {
  const purify: DOMPurify = createRequire(renderer)('dompurify')(window);
  const clean = purify.sanitize(
    `<svg xmlns="http://www.w3.org/2000/svg"><a>
      <animate attributeName="href" values="x;javascript:alert(1)" />
      <animate attributeName="opacity" values="0;1" />
    </a></svg>`,
    {
      PARSER_MEDIA_TYPE: 'application/xhtml+xml',
      USE_PROFILES: { svg: true },
      ADD_TAGS: ['animate'],
      ADD_ATTR: ['attributeName', 'values'],
    },
  );
  const svg = new DOMParser().parseFromString(clean, 'image/svg+xml');
  expect(svg.querySelector('animate[attributeName="href"]')).toBeNull();
  expect(svg.querySelector('animate[attributeName="opacity"]')).not.toBeNull();
});

it('does not inherit trusted math rendering from the options prototype', () => {
  const katex = createRequire(renderer)('katex');
  const options = Object.create({ trust: true });
  const output = katex.renderToString(String.raw`\href{javascript:alert(1)}{unsafe}`, options);

  expect(output).not.toContain('href="javascript:');
  expect(output).toContain('unsafe');
});
