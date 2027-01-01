import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion } from '../../src/types/index';

function grade(type: Assertion['type'], output: string) {
  return runAssertion({ assertion: { type }, test: {}, providerResponse: { output } });
}

describe('contains-html', () => {
  it.each([
    'Text with <strong>emphasis</strong> in it',
    '<br>',
    '<!DOCTYPE html>',
    '<body',
    '<x></y>',
    '<custom />',
    '&amp;<!-- comment -->',
    '<widget/> &amp;',
    '<widget><!-- comment -->',
    '<widget data-id="42">',
    '<widget title="a<b">',
    '<widget data-count=1<2 />',
  ])('recognizes HTML indicators in %s', async (output) => {
    expect((await grade('contains-html', output)).pass).toBe(true);
  });

  it.each([
    'if (a<b) return c>d',
    'if (b<a) { return c>d; }',
    'for (let i = 0; i<a.length; i++) {}',
    'function f(m: Map<Input, Output>) {}',

    'Generic <example> text',
    '<custom/>',
    '</custom>',
    ' class="value"',
    '&amp;&amp;',
    '<!-- a --><!-- b -->',
    '&amp;',
    '<!-- comment -->',
  ])('rejects isolated HTML-like syntax in %s', async (output) => {
    expect(await grade('contains-html', output)).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected output to contain HTML content',
    });
  });
});

describe('contains-html on long unclosed tags', () => {
  it.each([
    ['without a closing bracket', ''],
    ['with one trailing closing bracket', '>'],
  ])('scans input %s in linear time', async (_description, suffix) => {
    const input = '<x '.repeat(50_000) + suffix;
    const start = performance.now();
    const result = await grade('contains-html', input);
    // Rescanning from every tag start takes several seconds on this input.
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.pass).toBe(false);
  });
});

describe('is-html', () => {
  it.each([
    '  <h1>Title</h1> <p>Paragraph</p>  ',
    '<title>Page</title>',
    '<svg><circle /></svg>',
    '<template><div>x</div></template>',
    '<CUSTOM-ELEMENT>text</CUSTOM-ELEMENT>',
    '<html></html>',
    '<head></head>',
    '<body>x</body>',
    '<BODY attr="val">x</BODY>',
    '<body/>',
  ])('recognizes elements supplied by the author in %s', async (output) => {
    expect((await grade('is-html', output)).pass).toBe(true);
  });

  it.each([
    '<!DOCTYPE html>',
    '<headphones>x</headphones>',
    '<bodyguard>x</bodyguard>',
    '<htmlworld>x</htmlworld>',
    '<body ',
  ])('rejects parser-inserted wrappers in %s', async (output) => {
    expect(await grade('is-html', output)).toMatchObject({
      pass: false,
      reason: 'Output does not contain recognized HTML elements',
    });
  });

  it.each([
    'plain <body>',
    '<div>x</div> trailing text',
    '<table>stray text<tr><td>x</td></tr></table>',
  ])('rejects unwrapped text after parsing %s', async (output) => {
    expect(await grade('is-html', output)).toMatchObject({
      pass: false,
      reason: 'Output must be wrapped in HTML tags',
    });
  });

  it('rejects XML containing a recognized HTML element', async () => {
    expect(await grade('is-html', '<?xml version="1.0"?><div>x</div>')).toMatchObject({
      pass: false,
      reason: expect.stringContaining('appears to be XML'),
    });
  });

  it('reports empty input after trimming', async () => {
    expect(await grade('is-html', '   ')).toMatchObject({ pass: false, reason: 'Output is empty' });
  });

  it('finds a recognized leaf under 15,000 unknown elements', async () => {
    const input = '<notatag>'.repeat(15_000) + '<div>leaf</div>' + '</notatag>'.repeat(15_000);
    expect((await grade('is-html', input)).pass).toBe(true);
  });
});

it.each([
  ['not-is-html', 'Output is valid HTML'],
  ['not-contains-html', 'Expected output to not contain HTML content'],
] as const)('%s negates its verdict', async (type, reason) => {
  expect(await grade(type, '<p>text</p>')).toMatchObject({ pass: false, score: 0, reason });
  expect(await grade(type, 'text')).toMatchObject({ pass: true, score: 1 });
});

it('applies the HTML limit to UTF-16 code units before trimming', async () => {
  const document = '<div>' + '😀'.repeat(5 * 1024 * 1024 - 6) + 'x</div>';
  expect((await grade('contains-html', document)).pass).toBe(true);
  expect((await grade('contains-html', document + 'x')).pass).toBe(false);
  expect((await grade('contains-html', ' ' + document)).pass).toBe(false);
});
