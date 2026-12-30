import React from 'react';

import Mermaid from '@docusaurus/theme-mermaid/lib/theme/Mermaid/index.js';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import mermaid from 'mermaid';
import { afterEach, expect, it, vi } from 'vitest';
import reference from '../../docs/configuration/reference.md?raw';
import architecture from '../../docs/red-team/architecture.md?raw';
import { MermaidTestProvider, mermaidSiteConfig } from './mermaidBrowserRuntime';
import type { RenderResult } from 'mermaid';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fences(markdown: string) {
  return [...markdown.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((match) => match[1].trim());
}

const noteSequence = 'sequenceDiagram\nAlice->>Bob: Hello\nNote over Alice,Bob: Readable note';
const diagrams = [
  {
    name: 'configuration reference',
    value: fences(reference)[0],
    label: 'Provider',
    labels: [
      'API Response',
      'transformResponse',
      'options.transform',
      'contextTransform',
      'Test Assertions',
      'Context Assertions',
    ],
    switchesTheme: true,
  },
  {
    name: 'red-team architecture',
    value: fences(architecture)[0],
    label: 'Application Details',
    labels: [
      'Purpose & Policies',
      'YAML Configuration',
      'Plugins',
      'Case sources and checks',
      'Strategies',
      'Payload wrappers',
      'Probes',
      'Cases and setup rows',
      'HTTP API',
      'REST Endpoints',
      'Direct Model',
      'Browser Testing',
      'Browser automation',
      'Custom Providers',
      'Response Analysis',
      'Results & Reports',
    ],
    switchesTheme: false,
  },
  {
    name: 'red-team sequence',
    value: fences(architecture)[1],
    label: 'Promptfoo CLI',
    sequence: true,
    labels: [
      'Configured generator or remote service',
      'Target',
      'Configured grader',
      'Local storage',
      'Sharing destination',
      'Local persistence enabled',
      'Sharing enabled',
    ],
    switchesTheme: true,
  },
  // Keep note contrast coverage independent of the published sequence's optional sections.
  {
    name: 'sequence with a note',
    value: noteSequence,
    label: 'Alice',
    labels: ['Bob', 'Readable note'],
    sequence: true,
    switchesTheme: true,
  },
];

const modernColorCss = /color-mix\s*\(|(?:rgb|hsl|color)\s*\(\s*from\b/i;

function mounted(value: string, mode: 'light' | 'dark' = 'light') {
  return (
    <MermaidTestProvider mode={mode}>
      <Mermaid value={value} />
    </MermaidTestProvider>
  );
}

async function rendered(container: HTMLElement, label: string, labels: string[] = []) {
  await waitFor(() =>
    expect(container.querySelector('svg')?.textContent?.replace(/\s/g, '')).toContain(
      label.replace(/\s/g, ''),
    ),
  );
  const svg = container.querySelector('svg')!;
  expect(svg.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(svg.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(svg.querySelector('script, foreignObject, iframe, object, embed')).toBeNull();
  const attributes = [...svg.querySelectorAll('*')].flatMap((element) => [...element.attributes]);
  expect(attributes.filter((attribute) => /^on/i.test(attribute.name))).toEqual([]);
  // Relative-color functions introduced in Mermaid 13 must not raise the site's browser floor.
  expect(svg.outerHTML).not.toMatch(modernColorCss);
  for (const expected of labels) {
    expect(svg.textContent?.replace(/\s/g, '')).toContain(expected.replace(/\s/g, ''));
  }
  for (const text of svg.querySelectorAll('text')) {
    const style = getComputedStyle(text);
    expect(style.fill).not.toBe('none');
    expect(style.fill).not.toBe('rgba(0, 0, 0, 0)');
    expect(style.visibility).not.toBe('hidden');
  }
  paintSignature(svg);
  return svg;
}

function paintSignature(svg: SVGSVGElement) {
  const pairs = [...svg.querySelectorAll('g.node, g.cluster, g.actor-top, g[class^="note-"]')];
  expect(pairs.length).toBeGreaterThan(0);
  return pairs.map((pair) => {
    const text = pair.querySelector('text');
    const shape = pair.querySelector('rect');
    expect(text).not.toBeNull();
    expect(shape).not.toBeNull();
    const foreground = getComputedStyle(text!).fill;
    const background = getComputedStyle(shape!).fill;
    const stroke = getComputedStyle(shape!).stroke;
    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    expect(background).not.toBe('none');
    expect(foreground).not.toBe(background);
    expect(stroke).not.toBe('none');
    return { label: text!.textContent, foreground, background, stroke };
  });
}

function normalizedSvg(svg: string) {
  const container = document.createElement('div');
  container.innerHTML = svg;
  return container.querySelector('svg')!.outerHTML;
}

it.each(diagrams)(
  'mounts the $name diagram across light, dark and light modes',
  async ({ value, label, labels, switchesTheme, sequence }) => {
    const renderSpy = vi.spyOn(mermaid, 'render');
    // Mermaid loads diagram types on demand. Wait for the renderer before polling React's DOM.
    async function waitForRender(count: number) {
      await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(count));
      return (await renderSpy.mock.results[count - 1].value) as RenderResult;
    }

    const view = render(mounted(value));
    await waitForRender(1);
    const lightSvg = await rendered(view.container, label, labels);
    const light = lightSvg.outerHTML;
    const lightPaint = paintSignature(lightSvg);
    if (sequence) {
      if (value === noteSequence) {
        expect(lightSvg.querySelectorAll('g[class^="note-"] rect.note').length).toBeGreaterThan(0);
      } else {
        expect(lightSvg.querySelectorAll('text.loopText').length).toBeGreaterThan(0);
      }
      expect(lightSvg.querySelectorAll('g.actor-top text').length).toBeGreaterThan(0);
    } else {
      expect(lightSvg.querySelectorAll('g.cluster text.cluster-label').length).toBeGreaterThan(0);
      expect(lightSvg.querySelectorAll('g.node text').length).toBeGreaterThan(0);
    }
    view.rerender(mounted(value, 'dark'));
    const result = await waitForRender(2);
    await waitFor(() =>
      expect(view.container.querySelector('svg')?.outerHTML).toBe(normalizedSvg(result.svg)),
    );
    const darkSvg = await rendered(view.container, label, labels);
    const dark = darkSvg.outerHTML;
    if (switchesTheme) {
      expect(dark).not.toBe(light);
      expect(paintSignature(darkSvg)).not.toEqual(lightPaint);
    }
    view.rerender(mounted(value, 'light'));
    await waitForRender(3);
    await waitFor(() => expect(view.container.querySelector('svg')?.outerHTML).toBe(light));
    expect(paintSignature(await rendered(view.container, label, labels))).toEqual(lightPaint);
    for (const call of renderSpy.mock.results) {
      const { warnings } = (await call.value) as RenderResult;
      expect(warnings ?? []).toEqual([]);
    }
    if (label === 'Application Details') {
      const hrefs = [...view.container.querySelectorAll('a')].map((anchor) =>
        anchor.getAttribute('href'),
      );
      expect(hrefs).toEqual(
        expect.arrayContaining([
          '/docs/red-team/configuration',
          '/docs/red-team/configuration/#plugins',
          '/docs/red-team/configuration/#strategies',
        ]),
      );
      expect(view.container.textContent?.replace(/\s/g, '')).toContain('Purpose&Policies');
      expect(view.container.textContent?.replace(/\s/g, '')).toContain('Payloadwrappers');
    }
  },
);

it('preserves semantic formatting and strict links without executing callbacks', async () => {
  const callback = vi.fn();
  vi.stubGlobal('mermaidBrowserCallback', callback);
  const renderSpy = vi.spyOn(mermaid, 'render');
  const view = render(
    mounted(`flowchart LR
A["<b onmouseover='mermaidBrowserCallback()'>review</b><br/>read"] --> B["<strong>complete</strong>"]
C["safe documentation"] --> D["blocked link"]
click A call mermaidBrowserCallback()
click C "/docs/red-team/configuration" "documentation" _blank
click D "%6aavascript%3AmermaidBrowserCallback()"`),
  );
  const svg = await rendered(view.container, 'review');
  const bold = svg.querySelector('[font-weight="bold"]')!;
  expect(bold.textContent).toBe('review');
  expect(Number(getComputedStyle(bold).fontWeight)).toBeGreaterThanOrEqual(700);
  const lines = [...bold.closest('text')!.querySelectorAll('tspan')];
  const read = lines.find((line) => line.textContent === 'read')!;
  expect(read).toBeTruthy();
  expect(read.getBoundingClientRect().y).toBeGreaterThan(bold.getBoundingClientRect().y);
  fireEvent.mouseOver(bold);
  fireEvent.click(bold);
  expect(callback).not.toHaveBeenCalled();
  const anchors = [...svg.querySelectorAll('a')];
  expect(anchors).toHaveLength(1);
  expect(anchors[0].getAttribute('href')).toBe('/docs/red-team/configuration');
  expect(anchors[0].getAttribute('rel')?.split(/\s+/)).toEqual(
    expect.arrayContaining(['noopener', 'noreferrer']),
  );
  const { warnings } = (await renderSpy.mock.results[0].value) as RenderResult;
  expect(warnings).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'URL_REFUSED' })]),
  );
});

it.each([
  ['cluster', 'flowchart LR\nsubgraph cluster\nA["text"] --> B["more"]\nend'],
  ['note', noteSequence],
])(
  'detects relative-color CSS in the default dynamic %s output and removes it with site options',
  async (_name, value) => {
    mermaid.initialize({
      ...mermaidSiteConfig.options,
      theme: 'classic-dark',
      output: { cssVariables: true },
    });
    const dynamic = await mermaid.render('dynamic-color-control', value);
    expect(dynamic.svg).toMatch(modernColorCss);
    mermaid.initialize({ ...mermaidSiteConfig.options, theme: 'classic-dark' });
    const configured = await mermaid.render('static-color-control', value);
    expect(configured.svg).not.toMatch(modernColorCss);
  },
);

it('keeps static colors when diagram directives attempt to enable dynamic colors', async () => {
  const renderSpy = vi.spyOn(mermaid, 'render');
  const view = render(
    mounted(
      `%%{init: {"output":{"cssVariables":true}}}%%
flowchart LR
A["static colors"] --> B["readable"]`,
      'dark',
    ),
  );
  await rendered(view.container, 'static colors');
  const { warnings } = (await renderSpy.mock.results[0].value) as RenderResult;
  expect(warnings).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'CONFIG_SECURE_KEY' })]),
  );
});

it('recovers through the installed ErrorBoundary Try again action and renders a later theme change', async () => {
  const view = render(mounted('unsupported-diagram'));
  await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
  view.rerender(mounted('flowchart LR\nA["recovered"] --> B["complete"]'));
  expect(view.getByRole('alert')).toBeTruthy();
  fireEvent.click(view.getByRole('button', { name: 'Try again' }));
  const light = (await rendered(view.container, 'recovered')).outerHTML;
  expect(view.queryByRole('alert')).toBeNull();
  expect(document.querySelector('[id^="dmermaid-svg-"]')).toBeNull();
  view.rerender(mounted('flowchart LR\nA["recovered"] --> B["complete"]', 'dark'));
  await waitFor(() => expect(view.container.querySelector('svg')?.outerHTML).not.toBe(light));
  await rendered(view.container, 'recovered');
});
