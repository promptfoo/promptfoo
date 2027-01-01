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

it.each([
  { input: '<del><p>x</del>', tag: 'del' },
  { input: '<div><hgroup>x</div>', tag: 'hgroup' },
  { input: '<div>Unclosed div', tag: 'div' },
  { input: '<div><search></div>', tag: 'search' },
  { input: '<div><a href="/"><p>x</a></div>', tag: 'p' },
  { input: '<div><svg><circle r=1/></svg></div>', tag: 'circle' },
  { input: '<!DOCTYPE html><html><body><main><h1>Title</h1><p>Truncated', tag: 'main' },
  { input: '<div><span>Missing span end tag</div>', tag: 'span' },
  { input: '<div />', tag: 'div' },
  { input: '<p />', tag: 'p' },
  { input: '<body/>', tag: 'body' },
  { input: '<dl><dt>a</dl>', tag: 'dt' },
  { input: '<template><div>x</template>', tag: 'div' },
  { input: '<table><tfoot><tr><td>Summary<tbody><tr><td>A</table>', tag: 'tfoot' },
  { input: '<table><thead><tr><th>x</th></tr></table>', tag: 'thead' },
  { input: '<svg><circle cx="1"', tag: 'svg' },
  { input: '<svg><g><circle r="1"/></svg>', tag: 'g' },
  { input: '<math><mi>x</math>', tag: 'mi' },
  { input: '<svg data=x/>', tag: 'svg' },
  { input: '<table><thead><tbody></tbody><thead><tr><th>x</th></tr></table>', tag: 'thead' },
])('rejects unclosed $tag in $input', async ({ input, tag }) => {
  expect(await grade('is-html', input)).toMatchObject({
    pass: false,
    score: 0,
    reason: `Output contains an unclosed <${tag}> element`,
  });
  expect((await grade('not-is-html', input)).pass).toBe(true);
});

it.each([
  '<del><p>x</p></del>',
  '<a href="/"><p>x<table></table></a>',
  '<table><caption>Title</table>',
  '<p>First paragraph<p>Second paragraph',
  '<p data-value=x/>',
  '<div><a href="/"><p>x</p></a></div>',
  '<div><p>x<a href="/">y</a></div>',
  '<div><a href="/"><p>x<div>y</div></a></div>',
  '<div><svg><circle r="1"/></svg></div>',
  '<ul><li>One<li>Two</ul>',
  '<table><tr><td>1<td>2</table>',
  '<table><tbody><tr><td>A<tfoot><tr><td>Summary</table>',
  '<table><thead><tr><th>Head<tbody><tr><td>Body</table>',
  '<table><thead><tbody></tbody><thead><tbody></tbody><thead><tfoot></table>',
  '<dl><dt>Term<dd>Definition</dl>',
  '<svg><circle r="1"/></svg>',
  '<svg><circle r="1" /></svg>',
  '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
])('allows valid optional endings and foreign content in %s', async (input) => {
  expect((await grade('is-html', input)).pass).toBe(true);
});
