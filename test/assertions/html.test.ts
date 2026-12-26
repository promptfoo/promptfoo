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
    '<body></body>',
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

describe('required HTML end tags', () => {
  const unclosedExamples = [
    '<div>Unclosed div',
    '<!DOCTYPE html><html><body><main><h1>Title</h1><p>Truncated',
    '<span>unclosed inline',
    '<div />',
    '<p />',
    '<ul><li /></ul>',
    '<body/>',
    // Tag names colliding with Object.prototype members must not be exempted
    // by an inherited "rule".
    '<constructor><div></div>',
    '<tostring><div></div>',
  ];
  it.each([
    ...unclosedExamples,
    '<svg><circle></svg>',
    '<template><div>truncated</template>',
    '<table><thead><tr><th>x</th></tr></table>',
  ])('rejects %s', async (html) => {
    expect(await grade('is-html', html)).toMatchObject({
      pass: false,
      reason: expect.stringMatching(/not closed/),
    });
  });
  const stillValid = [
    '<p>one<p>two',
    '<ul><li>a<li>b</ul>',
    '<table><tr><td>a<td>b</table>',
    '<table><thead><tr><th>x</th><tbody><tr><td>y</td></table>',
    '<p>x<div>y</div><span>z</span>',
    '<br>',
    '<img src="x.png">',
    '<svg><circle r="1"/></svg>',
    '<div>' + '<p>x'.repeat(20000) + '</div>',
  ];
  it('accepts legal omissions, void tags and self-closing SVG', async () => {
    for (const html of stillValid) {
      expect((await grade('is-html', html)).pass).toBe(true);
    }
  });
  const cases: Array<[string, boolean, string]> = [
    // p: omissible before a block element or at end of parent.
    ['<div><p>a<div>b</div></div>', true, 'p before block'],
    ['<div><p>a</div>', true, 'p at end of parent'],
    ['<div><p>a</p><span>b</span></div>', true, 'explicit p'],
    ['<div><p>one<span>two</span></div>', true, 'span nests inside open p'],
    ['<p>x<div>y</div><span>z</span>', true, 'p followed by block, other element later'],
    ['<p>x<dialog>y</dialog>', true, 'p before dialog (in the spec list)'],
    ['<p>x<search>y</search>', true, 'p before search (in the spec list)'],
    // li: omissible before li or at end of parent.
    ['<ul><li>a<li>b</ul>', true, 'li before li'],
    ['<ul><li>a</ul>', true, 'li at end of parent'],
    ['<ul><li>a</li><li>b</li></ul>', true, 'explicit li'],
    // dt/dd: omissible before dt/dd or at end of parent.
    ['<dl><dt>a<dd>b</dl>', true, 'dt before dd'],
    ['<dl><dt>a</dl>', false, 'final dt requires an explicit end tag'],
    ['<del><p>x</del>', false, 'p at end of del'],
    ['<del><p>x</p></del>', true, 'explicit p at end of del'],
    ['<dl><dt>a</dt><dd>b</dd></dl>', true, 'explicit dt/dd'],
    // rt/rp: omissible before rt/rp or at end of parent.
    ['<ruby>x<rt>a<rp>b</ruby>', true, 'rt before rp'],
    ['<ruby>x<rt>a</rt><rp>b</rp></ruby>', true, 'explicit rt/rp'],
    // option/optgroup: omissible before option/optgroup or at end of parent.
    ['<select><option>a<option>b</select>', true, 'option before option'],
    ['<select><optgroup><option>a</select>', true, 'option/optgroup at end'],
    ['<select><option>a</option></select>', true, 'explicit option'],
    ['<select><option>a<hr><option>b</select>', true, 'option before hr'],
    [
      '<select><optgroup label="x"><option>a</option><hr><option>b</select>',
      true,
      'optgroup before hr',
    ],
    // thead: omissible only before tbody/tfoot.
    ['<table><thead><tr><th>x</th><tbody><tr><td>y</td></table>', true, 'thead before tbody'],
    ['<table><thead><tr><th>x</th></tr></table>', false, 'thead at end of table'],
    ['<table><thead><tr><th>x</th></tr></thead></table>', true, 'explicit thead'],
    // tbody: omissible before tbody/tfoot or at end of parent.
    [
      '<table><tbody><tr><td>a</td></tr><tbody><tr><td>b</td></tr></table>',
      true,
      'tbody before tbody',
    ],
    // tfoot: omissible only at end of parent.
    [
      '<table><tbody><tr><td>a</td></tr></tbody><tfoot><tr><td>b</td></tr></table>',
      true,
      'tfoot at end of table',
    ],
    // tr/td/th: omissible before same-family sibling or at end of parent.
    ['<table><tr><td>a<td>b</table>', true, 'td before td'],
    ['<table><thead><tr><th>a<th>b</thead></table>', true, 'th before th'],
    ['<table><tr><td>a</td></tr></table>', true, 'explicit tr/td'],
    // colgroup/caption: omissible when not followed by whitespace or a comment
    // (approximated as: followed by an element, or nothing follows).
    ['<table><colgroup><col><tr><td>x</td></tr></table>', true, 'colgroup before tr'],
    ['<table><colgroup><col></table>', true, 'colgroup at end'],
    ['<table><caption>cap<tr><td>x</td></tr></table>', true, 'caption before tr'],
    ['<table><caption>cap</table>', true, 'caption at end of table'],
    ['<table><caption>cap</caption><tr><td>x</td></tr></table>', true, 'explicit caption'],
    // template contents are traversed.
    ['<template><div>ok</div></template>', true, 'closed div in template'],
    // body end tag is omissible whenever not followed by a comment, even for
    // an explicitly started empty body (spec locks this boundary).
    ['<body>', true, 'empty explicit body'],
    ['<html><body>', true, 'empty explicit html and body'],
  ];
  it.each(cases)('checks omissions for %s', async (html, expected, note) => {
    expect((await grade('is-html', html)).pass, note).toBe(expected);
  });
  it.each([
    ['<div><a href="/"><p>x</a></div>', false],
    ['<div><a href="/"><p>x</p></a></div>', true],
    ['<div><p>x<a href="/">y</a></div>', true],
    ['<div><svg><circle r=1/></svg></div>', false],
    ['<div><svg><circle r="1"/></svg></div>', true],
  ] as const)('validates source end tags for %s', async (html, expected) => {
    expect((await grade('is-html', html)).pass).toBe(expected);
  });
});
