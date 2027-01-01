import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion } from '../../src/types/index';

function grade(type: Assertion['type'], output: string, value?: Assertion['value']) {
  return runAssertion({ assertion: { type, value }, test: {}, providerResponse: { output } });
}

describe('XML document validation', () => {
  it.each([
    '\uFEFF<root/>',
    '\n<!-- before --><root/><!-- after -->',
    '<!DOCTYPE 𐀀><𐀀/>',
    '<?xml version="1.0"?><?xml-stylesheet href="style.xsl"?><root xmlns:p="urn:x"><p:child/></root>',
  ])('accepts the well-formed document %s', async (xml) => {
    expect((await grade('is-xml', xml)).pass).toBe(true);
  });

  it('rejects malformed documents with a parsing diagnostic', async () => {
    for (const xml of [
      '<a></b>',
      '<a><b></a></b>',
      '<a/><b/>',
      '<a/>trailing',
      '<a attr=unquoted/>',
      '<root><!-- bad -- comment --></root>',
      '<root attr="1" attr="2"/>',
      '<p:root/>',
      '<root xmlns:xml="wrong"/>',
      '<root xmlns:a="urn:x" xmlns:b="urn:x" a:id="1" b:id="2"/>',
      '<root>&undefined;</root>',
      '<root>\u0001</root>',
      '',
      '"<a/>"',
      '```xml\n<a/>\n```',
    ]) {
      expect(await grade('is-xml', xml), xml).toMatchObject({
        pass: false,
        reason: expect.stringContaining('XML parsing failed'),
      });
    }
  });

  it('requires every rendered comma-separated path and reports only missing elements', async () => {
    const assertion: Assertion = {
      type: 'is-xml',
      value: 'root.item.price, root.item.{{field}}, root.id',
    };
    const check = (output: string) =>
      runAssertion({ assertion, test: { vars: { field: 'color' } }, providerResponse: { output } });
    const complete = '<root><item><price>9</price><color/></item><id/></root>';
    expect((await check(complete)).pass).toBe(true);
    expect(await check('<root><item><price>9</price></item></root>')).toMatchObject({
      assertion,
      pass: false,
      score: 0,
      reason: 'XML is missing required elements: root.item.color, root.id',
    });
  });

  it('rejects an unrecognized requirements object even when negated', async () => {
    await expect(
      grade('not-is-xml', '<root><item/></root>', { invalidKey: ['root.item'] }),
    ).rejects.toThrow('xml assertion must contain a string, array value, or no value');
  });
});

describe('XML document types', () => {
  it('rejects an internal subset even when the declaration is well-formed', async () => {
    const xml = '<!DOCTYPE root [<!ENTITY writer "Donald">]><root>&writer;</root>';
    expect(await grade('is-xml', xml)).toMatchObject({
      pass: false,
      reason: 'DTD internal subsets are not supported by is-xml validation',
    });
  });

  it.each([
    '<!DOCTYPE root PUBLIC "-//x//EN" "weird[bracket].dtd"><root>&external;</root>',
    '<?xml version="1.0" standalone="no"?><!DOCTYPE root SYSTEM "weird[name].dtd"><root>&external;</root>',
  ])('accepts entities with an external subset in %s', async (xml) => {
    expect((await grade('is-xml', xml)).pass).toBe(true);
  });

  it.each([
    '<?xml version="1.0" standalone="yes"?><!DOCTYPE root SYSTEM "entities.dtd"><root>&external;</root>',
    '<!DOCTYPE root><root>&undefined;</root>',
  ])('rejects an undeclared entity in %s', async (xml) => {
    expect(await grade('is-xml', xml)).toMatchObject({
      pass: false,
      reason: expect.stringContaining('XML parsing failed'),
    });
  });

  it('rejects malformed DOCTYPE names and external identifiers', async () => {
    for (const xml of [
      '<!DOCTYPE><root/>',
      '<!DOCTYPEroot><root/>',
      '<!DOCTYPE 123><root/>',
      '<!DOCTYPE root junk><root/>',
      '<!DOCTYPE root SYSTEM><root/>',
      '<!DOCTYPE root SYSTEM "sys.dtd" junk><root/>',
      '<!DOCTYPE root SYSTEM "sys.dtd#fragment"><root/>',
      '<!DOCTYPE root PUBLIC "-//x//EN"><root/>',
      '<!DOCTYPE root PUBLIC "-//x//EN" "sys.dtd#fragment"><root/>',
      '<!DOCTYPE root PUBLIC "-//x//[invalid]//EN" "sys.dtd"><root/>',
      '<!DOCTYPE root PUBLIC "-//x//\tinvalid//EN" "sys.dtd"><root/>',
    ]) {
      expect(await grade('is-xml', xml), xml).toMatchObject({
        pass: false,
        reason: 'XML parsing failed: Malformed DOCTYPE declaration',
      });
    }
  });
});

describe('XML fragment extraction', () => {
  it('accepts XML surrounded by prose only in fragment mode', async () => {
    const xml = '<root><item/><price/></root>';
    const output = 'result: ' + xml;
    expect((await grade('not-is-xml', xml)).pass).toBe(false);
    expect((await grade('not-is-xml', output)).pass).toBe(true);
    expect((await grade('contains-xml', output)).pass).toBe(true);
    expect((await grade('contains-xml', 'plain text')).pass).toBe(false);
  });

  it('does not treat invalid indices as child names in lenient fragments', async () => {
    const output = '<row><01/><-1/></row><row/>';
    expect((await grade('contains-xml', output, 'row.1')).pass).toBe(true);
    for (const path of ['row.01', 'row.-1']) {
      expect((await grade('not-contains-xml', output, path)).pass, path).toBe(true);
    }
  });

  it('allows different repeated fragments to satisfy each required path', async () => {
    const output = 'Result: <item><name/></item> then <item><price/></item>';
    const paths = ['item.name', 'item.price'];
    expect((await grade('contains-xml', output, paths)).pass).toBe(true);
    expect((await grade('not-contains-xml', output, paths)).pass).toBe(false);
    expect((await grade('not-contains-xml', output, ['item.name', 'item.0.price'])).pass).toBe(
      true,
    );
  });

  it('applies an array of requirements across fragments', async () => {
    const paths = ['item', 'price'];
    expect((await grade('contains-xml', 'result: <item/> and <price/>', paths)).pass).toBe(true);
    expect((await grade('contains-xml', 'result: <item/>', paths)).pass).toBe(false);
  });

  it('keeps top-level siblings grouped across a mismatched wrapper', async () => {
    const output = '<x/><orphan><a/><b/></wrong><y/>';
    const paths = ['x', 'orphan.a', 'orphan.b', 'y'];
    expect((await grade('contains-xml', output, paths)).pass).toBe(true);
    expect((await grade('contains-xml', output, ['a', 'b'])).pass).toBe(false);

    const rejected = '<x/><constructor><a/><b/></wrong><y/>';
    expect((await grade('contains-xml', rejected, ['a', 'b'])).pass).toBe(true);
  });

  it('tries sibling groups before reparsing individual fragments', async () => {
    const parse = vi.spyOn(XMLParser.prototype, 'parse');
    onTestFinished(() => parse.mockRestore());
    const output = '<p><a/></wrong>'.repeat(100) + '<q><b/><c/></wrong>';
    expect((await grade('contains-xml', output, ['b', 'c'])).pass).toBe(true);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('finds a Unicode element and its attribute after an unclosed tag', async () => {
    const input =
      'Text <unclosed><élément label="Crème brûlée 東京">Café 東京 مرحبا</élément> more';
    expect((await grade('contains-xml', input, ['élément.@_label'])).pass).toBe(true);
  });

  it.each(['<!-- </root> -->', '<![CDATA[</root>]]>', '<?data </root>?>'])(
    'ignores markup inside %s',
    async (literal) => {
      const embedded = literal.replace('</root>', '<root><child/></root>');
      expect((await grade('contains-xml', embedded, ['root.child'])).pass).toBe(false);
      expect(
        (await grade('contains-xml', `<root>${literal}<child/></root>`, ['root.child'])).pass,
      ).toBe(true);
    },
  );

  it('tries a later fragment when a sibling contains a forbidden name', async () => {
    expect(
      (await grade('contains-xml', '<constructor/> text <root><child/></root>', ['root.child']))
        .pass,
    ).toBe(true);
  });

  it('negates a match only at the outermost fragment root', async () => {
    const output = 'Text <wrapper><root><child/></root></wrapper>';
    const inner = { requiredElements: ['root.child'] };
    const outer = { requiredElements: ['wrapper.root.child'] };
    expect(await grade('contains-xml', output, inner)).toMatchObject({
      pass: false,
      reason: 'No valid XML content found matching the requirements',
    });
    expect((await grade('not-contains-xml', output, inner)).pass).toBe(true);
    expect((await grade('not-contains-xml', output, outer)).pass).toBe(false);
  });

  it('avoids reparsing nested candidates in a deeply nested document', async () => {
    const parse = vi.spyOn(XMLParser.prototype, 'parse');
    onTestFinished(() => parse.mockRestore());
    const input = '<a>'.repeat(1000) + '</a>'.repeat(1000);
    expect((await grade('contains-xml', input, ['a.missing'])).pass).toBe(false);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it.each([
    ['<a', 5000],
    ['<!--', 10_000],
  ] as const)('rejects a long stream of unclosed %s', async (token, count) => {
    expect(await grade('contains-xml', token.repeat(count))).toMatchObject({
      pass: false,
      reason: 'No XML content found in the output',
    });
  });
});

describe.each(['is-xml', 'contains-xml'] as const)('%s required paths', (type) => {
  it('matches falsy values and real names that shadow prototype properties', async () => {
    const names = [
      'toString',
      '__toString',
      'valueOf',
      'hasOwnProperty',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__',
    ];
    const elements = names.map((name) => '<' + name + '/>').join('');
    const xml = '<root><empty/><enabled>false</enabled><count>0</count>' + elements + '</root>';
    const paths = ['empty', 'enabled', 'count', ...names].map((name) => 'root.' + name);
    expect(await grade(type, xml, paths)).toMatchObject({ pass: true, score: 1 });
  });

  it('selects the indexed sibling and rejects non-element properties', async () => {
    const xml = '<root><toString><first/></toString><toString><valueOf/></toString></root>';
    const paths = ['root.toString', 'root.toString.0.first', 'root.toString.1.valueOf'];
    expect((await grade(type, xml, paths)).pass).toBe(true);
    for (const missing of [
      'toString',
      'root.__toString',
      'root.toString.0.toString',
      'root.toString.0.valueOf',
      'root.toString.0.first.child',
      'root.toString.length',
      'root.toString.01',
    ]) {
      expect((await grade(type, xml, [missing])).pass, missing).toBe(false);
    }
    expect((await grade(type, '<root><__toString/></root>', ['root.toString'])).pass).toBe(false);
  });

  const items = '<order><item><name/></item><item><name/><price>0</price></item></order>';
  const nested = '<order><item><tag/><tag/></item><item><tag/><tag><id/></tag></item></order>';
  it.each([
    ['<order><item><name/></item></order>', 'order.item.name', true],
    ['<order><item><name/></item></order>', 'order.item.0.name', false],
    ['<order><item/><item><name/></item></order>', 'order.item.name', true],
    [items, 'order.item.name', true],
    [items, 'order.item.price', true],
    [items, 'order.item.missing', false],
    [items, 'order.item.0.name', true],
    [items, 'order.item.1.name', true],
    [items, 'order.item.2.name', false],
    [items, 'order.item.0.price', false],
    [items, 'order.item.1.price', true],
    [nested, 'order.item.tag.id', true],
    [nested, 'order.item.tag.missing', false],
    [nested, 'order.item.tag.0.id', false],
    [nested, 'order.item.1.tag.id', true],
  ])('checks %s for %s', async (xml, path, matches) => {
    expect(await grade(type, xml, [path])).toMatchObject({ pass: matches, score: Number(matches) });
    expect(await grade(`not-${type}`, xml, [path])).toMatchObject({
      pass: !matches,
      score: Number(!matches),
    });
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'rejects the reserved name %s',
    async (name) => {
      const xml = '<root><' + name + '>value</' + name + '></root>';
      expect((await grade(type, xml)).pass).toBe(false);
    },
  );
});

it.each(['"one\'two"', '"one > two /> three"', '"one\ttwo"', '""'])(
  'should find the element and attribute paths with quoted value %s',
  async (attribute) => {
    const input = `Text <root><child label=${attribute}>Content</child></root> more`;

    expect((await grade('contains-xml', input, ['root.child', 'root.child.@_label'])).pass).toBe(
      true,
    );
  },
);
