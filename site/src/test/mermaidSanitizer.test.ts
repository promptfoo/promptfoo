import { createRequire } from 'node:module';

import { expect, it } from 'vitest';
import config from '../../docusaurus.config';
import type { InitializeConfig } from 'mermaid';

const require = createRequire(import.meta.url);
const themeRequire = createRequire(require.resolve('@docusaurus/theme-mermaid'));
const renderer = themeRequire.resolve('mermaid');
const themeConfig = config.themeConfig!.mermaid as {
  theme: { light: 'classic'; dark: 'classic-dark' };
  options: InitializeConfig;
};

async function renderDiagram(text: string) {
  const { default: mermaid } = (await import(renderer)) as typeof import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    ...themeConfig.options,
    theme: themeConfig.theme.light,
  });
  const result = await mermaid.render('docs-diagram', text);
  const diagram = document.createElement('div');
  diagram.innerHTML = result.svg;
  return { ...result, diagram };
}

it('renders formatted SVG labels without executable attributes', async () => {
  const { diagram } = await renderDiagram(
    `flowchart LR
      A["<b onmouseover='alert(1)'>review</b><br/>read"] --> B["<strong>complete</strong>"]`,
  );
  expect(diagram.textContent).toContain('review');
  expect(diagram.textContent).toContain('read');
  expect(diagram.querySelector('[font-weight="bold"]')).toHaveTextContent('review');
  expect(diagram.querySelector('script, foreignObject, iframe, object, embed')).toBeNull();
  const attributes = [...diagram.querySelectorAll('*')].flatMap((element) => [
    ...element.attributes,
  ]);
  expect(attributes.filter((attribute) => /^on/i.test(attribute.name))).toEqual([]);
});

it.each([
  '/docs/red-team/configuration',
  '../reference',
  'https://example.org/docs',
  'mailto:docs@example.org',
])('retains safe documentation link %s with safe new-window attributes', async (url) => {
  const { diagram } = await renderDiagram(`flowchart LR
A["review"]
click A "${url}" "documentation" _blank`);
  const anchor = diagram.querySelector('a');
  expect(anchor).not.toBeNull();
  expect([...anchor!.attributes].find((attribute) => attribute.localName === 'href')?.value).toBe(
    url,
  );
  expect(anchor!.getAttribute('target')).toBe('_blank');
  expect(anchor!.getAttribute('rel')?.split(/\s+/)).toEqual(
    expect.arrayContaining(['noopener', 'noreferrer']),
  );
  expect(diagram.textContent).toContain('review');
});

it.each([
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  '%6aavascript%3Aalert(1)',
  '%256aavascript%253Aalert(1)',
  'javascript&colon;alert(1)',
  'javascript#colon;alert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,unsafe',
  'file:///private',
  '//example.org/path',
  '%2f%2fexample.org/path',
])('rejects executable or network-path link %s without dropping its label', async (url) => {
  const { diagram, warnings } = await renderDiagram(`flowchart LR
A["review"]
click A "${url}"`);
  expect(diagram.textContent).toContain('review');
  expect(
    [...diagram.querySelectorAll('*')]
      .flatMap((element) => [...element.attributes])
      .filter((attribute) => attribute.localName === 'href'),
  ).toEqual([]);
  expect(warnings).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'URL_REFUSED' })]),
  );
});

it('does not let a diagram directive weaken the configured security boundary', async () => {
  const { diagram, warnings } =
    await renderDiagram(`%%{init: {"securityLevel":"loose","linkSchemes":["javascript"]}}%%
flowchart LR
A["review"]
click A "javascript:alert(1)"`);
  expect(diagram.textContent).toContain('review');
  expect(diagram.querySelector('a')).toBeNull();
  expect(warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'CONFIG_SECURE_KEY' }),
      expect.objectContaining({ code: 'URL_REFUSED' }),
    ]),
  );
});

it('recovers after a structured unsupported-diagram error without inserting error DOM', async () => {
  const { default: mermaid } = (await import(renderer)) as typeof import('mermaid');
  mermaid.initialize({ ...themeConfig.options, theme: themeConfig.theme.light });
  const previous = document.body.innerHTML;
  await expect(mermaid.render('docs-recovery', 'unsupported-diagram')).rejects.toMatchObject({
    code: 'UNSUPPORTED_DIAGRAM',
  });
  expect(document.body.innerHTML).toBe(previous);
  const { svg } = await mermaid.render(
    'docs-recovery',
    `flowchart LR
A["recovered"] --> B["complete"]`,
  );
  const diagram = document.createElement('div');
  diagram.innerHTML = svg;
  expect(diagram.querySelector('svg')?.id).toBe('docs-recovery');
  expect(diagram.textContent).toContain('recovered');
});
