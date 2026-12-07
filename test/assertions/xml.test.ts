import dedent from 'dedent';
import { XMLParser } from 'fast-xml-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { containsXml, validateXml } from '../../src/assertions/xml';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('validateXml', () => {
  it('should validate a simple valid XML string', () => {
    expect(validateXml('<root><child>Content</child></root>')).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should invalidate a malformed XML string', () => {
    expect(validateXml('<root><child>Content</child></root')).toEqual({
      isValid: false,
      reason: expect.stringContaining('XML parsing failed'),
    });
  });

  it('should validate well-formed XML edge cases', () => {
    for (const valid of [
      '<root/>',
      '  <root/>\n',
      '\uFEFF<root/>',
      '\n<!-- before --><root/>',
      '<!-- before --><root/><!-- after -->',
      '<𐀀>astral name</𐀀>',
      '<!DOCTYPE root><root/>',
      '<!DOCTYPE 𐀀><𐀀/>',
    ]) {
      expect(validateXml(valid)).toEqual({
        isValid: true,
        reason: 'XML is valid and contains all required elements',
      });
    }
  });

  it('should invalidate non-well-formed XML the lenient parser accepts', () => {
    for (const malformed of [
      '<a></b>', // mismatched tags
      '<a><b></a></b>', // improperly nested
      '<a>text</a><b>more</b>', // multiple root elements
      '<a attr=unquoted>x</a>', // unquoted attribute value
      '<a/><b/>', // multiple self-closing root elements
      '<a/>trailing', // text outside the root element
      '<root><!-- bad -- comment --></root>', // invalid comment body
      '<root attr="1" attr="2"/>', // duplicate attributes
      '<p:root/>', // unbound namespace prefix
      '<root xmlns:xml="wrong"/>', // invalid reserved namespace binding
      '<root xmlns:a="urn:x" xmlns:b="urn:x" a:id="1" b:id="2"/>', // duplicate expanded attributes
      '<root>&undefined;</root>', // undeclared entity
      '<!DOCTYPE root><root>&undefined;</root>', // bare doctype cannot declare entities
      '<root>\u0001</root>', // disallowed XML character
      '', // missing root element
      '"<a/>"', // quoted XML output
      '```xml\n<a/>\n```', // fenced XML output
    ]) {
      expect(validateXml(malformed)).toEqual({
        isValid: false,
        reason: expect.stringContaining('XML parsing failed'),
      });
    }
  });

  it('should reject DTD internal subsets that cannot be fully validated', () => {
    for (const xml of [
      '<!DOCTYPE root [<!ENTITY writer "Donald">]><root>&writer;</root>',
      '<!DOCTYPE root [<!ENTITY logo SYSTEM "logo.png" NDATA png>]><root>&logo;</root>',
      '<!DOCTYPE root [<!ENTITY bad "<a>">]><root>&bad;</root>',
      '<!DOCTYPE root [<!ELEMENT root (child>]><root/>',
    ]) {
      // A DTD internal subset is a deliberate policy rejection, so the reason
      // is reported verbatim rather than wrapped as an "XML parsing failed" error.
      expect(validateXml(xml)).toEqual({
        isValid: false,
        reason: 'DTD internal subsets are not supported by is-xml validation',
      });
    }
  });

  it('should accept external DOCTYPEs whose quoted system identifiers contain brackets', () => {
    // The `[` lives inside a quoted SYSTEM literal, so it must not be
    // mistaken for the start of an internal subset and rejected.
    for (const xml of [
      '<!DOCTYPE root SYSTEM "weird[name].dtd"><root/>',
      '<!DOCTYPE root PUBLIC "-//x//EN" "weird[bracket].dtd"><root/>',
    ]) {
      expect(validateXml(xml)).toEqual({
        isValid: true,
        reason: 'XML is valid and contains all required elements',
      });
    }
  });

  it('should accept external DOCTYPE entity references without loading external resources', () => {
    for (const xml of [
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><body>&nbsp;</body></html>',
      '<?xml version="1.0" standalone="no"?><!DOCTYPE root SYSTEM "entities.dtd"><root>&external;</root>',
    ]) {
      expect(validateXml(xml)).toEqual({
        isValid: true,
        reason: 'XML is valid and contains all required elements',
      });
    }
  });

  it('should reject undeclared external entities in standalone documents', () => {
    expect(
      validateXml(
        '<?xml version="1.0" standalone="yes"?><!DOCTYPE root SYSTEM "entities.dtd"><root>&external;</root>',
      ),
    ).toEqual({
      isValid: false,
      reason: expect.stringContaining('XML parsing failed'),
    });
  });

  it('should reject malformed external DOCTYPE declarations', () => {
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
      expect(validateXml(xml)).toEqual({
        isValid: false,
        reason: 'XML parsing failed: Malformed DOCTYPE declaration',
      });
    }
  });

  it('should validate XML with attributes', () => {
    expect(validateXml('<root><child id="1">Content</child></root>')).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should validate XML with namespaces', () => {
    expect(
      validateXml('<root xmlns:ns="http://example.com"><ns:child>Content</ns:child></root>'),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should validate when all required elements are present', () => {
    expect(
      validateXml(
        '<analysis><classification>T-shirt</classification><color>Red</color></analysis>',
        ['analysis.classification', 'analysis.color'],
      ),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should invalidate when a required element is missing', () => {
    expect(
      validateXml('<analysis><classification>T-shirt</classification></analysis>', [
        'analysis.classification',
        'analysis.color',
      ]),
    ).toEqual({
      isValid: false,
      reason: 'XML is missing required elements: analysis.color',
    });
  });

  it('should validate nested elements correctly', () => {
    expect(
      validateXml('<root><parent><child><grandchild>Content</grandchild></child></parent></root>', [
        'root.parent.child.grandchild',
      ]),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should invalidate when a nested required element is missing', () => {
    expect(
      validateXml('<root><parent><child></child></parent></root>', [
        'root.parent.child.grandchild',
      ]),
    ).toEqual({
      isValid: false,
      reason: 'XML is missing required elements: root.parent.child.grandchild',
    });
  });

  it('should handle empty elements correctly', () => {
    expect(
      validateXml('<root><emptyChild></emptyChild><nonEmptyChild>Content</nonEmptyChild></root>', [
        'root.emptyChild',
        'root.nonEmptyChild',
      ]),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should validate XML with multiple siblings', () => {
    expect(
      validateXml('<root><child>Content1</child><child>Content2</child></root>', ['root.child']),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should validate indexed required elements within repeated siblings', () => {
    expect(
      validateXml('<root><item><name>First</name></item><item><name>Second</name></item></root>', [
        'root.item.0.name',
        'root.item.1.name',
      ]),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should handle XML with CDATA sections', () => {
    expect(
      validateXml('<root><child><![CDATA[<p>This is CDATA content</p>]]></child></root>', [
        'root.child',
      ]),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should validate XML with processing instructions', () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet type="text/xsl" href="style.xsl"?><root><child>Content</child></root>';
    expect(validateXml(xml, ['root.child'])).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should handle XML with comments', () => {
    expect(
      validateXml('<root><!-- This is a comment --><child>Content</child></root>', ['root.child']),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should validate the example XML structure', () => {
    const xml = dedent`
      <analysis>
        <classification>T-shirt/top</classification>
        <color>White with black print</color>
        <features>Large circular graphic design on the front, resembling a smiley face or emoji</features>
        <style>Modern, casual streetwear</style>
        <confidence>9</confidence>
        <reasoning>The image clearly shows a short-sleeved garment with a round neckline, which is characteristic of a T-shirt. The large circular graphic on the front is distinctive and appears to be a stylized smiley face or emoji design, which is popular in contemporary casual fashion. The stark contrast between the white fabric and black print is very clear, leaving little room for misinterpretation. The style is unmistakably modern and aligned with current trends in graphic tees. My confidence is high (9) because all elements of the image are clear and consistent with a typical graphic T-shirt design.</reasoning>
      </analysis>
    `;
    expect(
      validateXml(xml, [
        'analysis.classification',
        'analysis.color',
        'analysis.features',
        'analysis.style',
        'analysis.confidence',
        'analysis.reasoning',
      ]),
    ).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should reject the example XML structure when a required element is missing', () => {
    const xml = dedent`
      <analysis>
        <classification>T-shirt/top</classification>
        <color>White with black print</color>
        <style>Modern, casual streetwear</style>
        <confidence>9</confidence>
        <reasoning>The image clearly shows a short-sleeved garment with a round neckline, which is characteristic of a T-shirt.</reasoning>
      </analysis>
    `;
    expect(
      validateXml(xml, [
        'analysis.classification',
        'analysis.color',
        'analysis.features',
        'analysis.style',
        'analysis.confidence',
        'analysis.reasoning',
      ]),
    ).toEqual({
      isValid: false,
      reason: 'XML is missing required elements: analysis.features',
    });
  });
});

describe('containsXml', () => {
  it('associates a declaration or external DOCTYPE with its own document only', () => {
    const xml11 = '<?xml version="1.1"?>\n<!-- source --><root>&#x1;</root>';
    const external = '<!DOCTYPE html SYSTEM "entities.dtd"><html>&nbsp;</html>';
    expect(containsXml(`Prose ${xml11} then ${external}`, ['root', 'html']).isValid).toBe(true);
    expect(containsXml(`${external} and <root>&nbsp;</root>`, ['root']).isValid).toBe(false);
    expect(containsXml('<!DOCTYPE root [<!ENTITY text "data">]><root/>').isValid).toBe(false);
  });

  it.each(['<?xml-stylesheet type="text/xsl"?> ', 'Prose <unclosed> '])(
    'preserves the declaration of an embedded document after %s',
    (prefix) => {
      const xml = '<?xml version="1.1"?><root>&#x1;</root>';
      expect(containsXml(prefix + xml, ['root']).isValid).toBe(true);
    },
  );

  it('rejects an internal DTD even when recovering a fragment after an unclosed tag', () => {
    const input = 'Prose <unclosed> <!DOCTYPE root [<!ENTITY text "data">]><root/>';
    expect(containsXml(input, ['root']).isValid).toBe(false);
  });

  it.each(['<!-- ] -->', '<?instruction ]?>'])(
    'rejects internal DTDs that contain %s',
    (subsetContent) => {
      const xml = `<!DOCTYPE root [${subsetContent}<!ENTITY text "data">]><root/>`;
      expect(containsXml(xml, ['root']).isValid).toBe(false);
    },
  );

  it.each(['\u0085', '\u2028'])('preserves XML 1.1 prolog line breaks (%j)', (lineBreak) => {
    const xml = `<?xml version="1.1"?>${lineBreak}<root>&#x1;</root>`;
    expect(containsXml(xml, ['root']).isValid).toBe(true);
  });

  it('should return true when valid XML is present', () => {
    const input = 'Some text <root><child>Content</child></root> more text';
    const result = containsXml(input);
    expect(result.isValid).toBe(true);
  });

  it.each([
    '<root attr=unquoted>value</root>',
    '<root enabled/>',
    '<root attr="1" attr="2"/>',
    '<root><!-- bad -- comment --></root>',
    '<root>&undefined;</root>',
    '<root>\u0001</root>',
    '<p:root/>',
    '<root xmlns:xml="wrong"/>',
    '<root xmlns:a="urn:x" xmlns:b="urn:x" a:id="1" b:id="2"/>',
  ])('should reject malformed XML fragments: %s', (xml) => {
    expect(containsXml(`Text ${xml} more`)).toEqual({
      isValid: false,
      reason: 'No valid XML content found matching the requirements',
    });
  });

  it('should not accept required elements from malformed fragments', () => {
    const input = '<valid/> text <root attr=unquoted><child>Content</child></root>';

    expect(containsXml(input, ['valid', 'root.child']).isValid).toBe(false);
    expect(containsXml(input, ['valid']).isValid).toBe(true);
  });

  it('should find valid fragments after malformed ones', () => {
    const input = '<root attr=unquoted>value</root> text <valid><child/></valid>';

    expect(containsXml(input, ['valid.child']).isValid).toBe(true);
  });

  it('should satisfy requirements from valid fragments around malformed XML', () => {
    const input = '<valid1/> <bad attr=unquoted/> <valid2/>';

    expect(containsXml(input, ['valid1', 'valid2']).isValid).toBe(true);
    expect(containsXml(input, ['valid1', 'bad', 'valid2']).isValid).toBe(false);
  });

  it('should return false when no XML is present', () => {
    const input = 'This is just plain text';
    expect(containsXml(input)).toEqual({
      isValid: false,
      reason: 'No XML content found in the output',
    });
  });

  it('should validate required elements', () => {
    const input = 'Text <root><child>Content</child></root> more';
    const result = containsXml(input, ['root.child']);
    expect(result.isValid).toBe(true);
  });

  it('should validate indexed required elements within extracted XML', () => {
    const input =
      'Text <root><item><name>First</name></item><item><name>Second</name></item></root> more';
    const result = containsXml(input, ['root.item.1.name']);
    expect(result.isValid).toBe(true);
  });

  it('should return false when required elements are missing', () => {
    const input = 'Text <root><child>Content</child></root> more';
    expect(containsXml(input, ['root.missing'])).toEqual({
      isValid: false,
      reason: 'No valid XML content found matching the requirements',
    });
  });

  it('should handle multiple XML fragments', () => {
    const input = '<root1>Content</root1> text <root2><child>More</child></root2>';
    const result = containsXml(input, ['root2.child']);
    expect(result.isValid).toBe(true);
  });

  it('should validate requirements across multiple XML fragments', () => {
    const input = '<xml1>content1</xml1> more text <xml2>content2</xml2>';
    const result = containsXml(input, ['xml1', 'xml2']);
    expect(result.isValid).toBe(true);
  });

  it('should allow non-XML text between well-formed required fragments', () => {
    const input = '<xml1>content1</xml1> prose & more text <xml2>content2</xml2>';

    expect(containsXml(input, ['xml1', 'xml2']).isValid).toBe(true);
  });

  it('keeps repeated sibling roots indexed when traversing required paths', () => {
    const input = '<root><child/></root> prose <root><child/></root>';
    expect(containsXml(input, ['root.0.child', 'root.1.child']).isValid).toBe(true);
    expect(containsXml(input, ['root.child']).isValid).toBe(false);
  });

  it('can match a sibling when another fragment uses a name rejected by the data extractor', () => {
    expect(containsXml('<valid/> prose <constructor/>', ['valid']).isValid).toBe(true);
  });

  it('should validate namespace bindings within each fragment', () => {
    const input =
      '<first xmlns:p="urn:first"><p:child/></first> text <second xmlns:p="urn:second"><p:child/></second>';

    expect(containsXml(input, ['first.p:child', 'second.p:child']).isValid).toBe(true);
    expect(containsXml('<first xmlns:p="urn:first"/> text <p:second/>', ['p:second']).isValid).toBe(
      false,
    );
  });

  it('should find valid XML after earlier unclosed tags', () => {
    const input = 'Text <unclosed><root><child>Content</child></root>';
    const result = containsXml(input, ['root.child']);
    expect(result.isValid).toBe(true);
  });

  it('should find valid XML with non-ASCII element names', () => {
    const input = 'Text <élément>Content</élément> more';

    expect(containsXml(input, ['élément'])).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should find valid XML with non-ASCII text content', () => {
    const input = 'Text <root><child>Café 東京 مرحبا</child></root> more';

    expect(containsXml(input, ['root.child'])).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should find valid XML with non-ASCII attribute values', () => {
    const input = 'Text <root><child label="Crème brûlée 東京">Content</child></root> more';

    expect(containsXml(input, ['root.child.@_label'])).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should ignore pseudo-closing tags inside comments when extracting candidates', () => {
    const input = '<root><!-- </root> --><child>Content</child></root>';

    expect(containsXml(input, ['root.child'])).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it.each(['"one\'two"', '"one > two /> three"', '"one\ttwo"', '""'])(
    'should find the element and attribute paths with quoted value %s',
    (attribute) => {
      const input = `Text <root><child label=${attribute}>Content</child></root> more`;

      expect(containsXml(input, ['root.child', 'root.child.@_label'])).toEqual({
        isValid: true,
        reason: 'XML is valid and contains all required elements',
      });
    },
  );

  it('should ignore pseudo-closing tags inside CDATA when extracting candidates', () => {
    const input = '<root><![CDATA[</root>]]><child>Content</child></root>';

    expect(containsXml(input, ['root.child'])).toEqual({
      isValid: true,
      reason: 'XML is valid and contains all required elements',
    });
  });

  it('should keep required elements root-relative within a valid candidate', () => {
    const input = 'Text <wrapper><root><child>Content</child></root></wrapper>';

    expect(containsXml(input, ['root.child'])).toEqual({
      isValid: false,
      reason: 'No valid XML content found matching the requirements',
    });
  });

  it('should not parse every nested candidate when required elements are missing', () => {
    const parseSpy = vi.spyOn(XMLParser.prototype, 'parse');
    const input = `${'<a>'.repeat(1000)}${'</a>'.repeat(1000)}`;

    expect(containsXml(input, ['a.missing'])).toEqual({
      isValid: false,
      reason: 'No valid XML content found matching the requirements',
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('should reject malformed opening tag streams without catastrophic backtracking', () => {
    const input = '<a'.repeat(5000);

    expect(containsXml(input)).toEqual({
      isValid: false,
      reason: 'No XML content found in the output',
    });
  });

  it('should reject malformed comment streams without quadratic declaration scans', () => {
    const input = '<!--'.repeat(10000);

    expect(containsXml(input)).toEqual({
      isValid: false,
      reason: 'No XML content found in the output',
    });
  });
});

describe.each([
  { name: 'is-xml', validate: validateXml },
  { name: 'contains-xml', validate: containsXml },
])('$name required element names', ({ validate }) => {
  it.each(['toString', 'root.toString', 'root.item.0.toString'])(
    'rejects an inherited property at %s',
    (requiredElement) => {
      expect(
        validate('<root><item><name>First</name></item><item>Second</item></root>', [
          requiredElement,
        ]).isValid,
      ).toBe(false);
    },
  );

  it('accepts empty, false, and zero element values', () => {
    expect(
      validate('<root><empty/><enabled>false</enabled><count>0</count></root>', [
        'root.empty',
        'root.enabled',
        'root.count',
      ]).isValid,
    ).toBe(true);
  });

  it.each([
    'toString',
    'valueOf',
    'hasOwnProperty',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ])('matches an actual %s element by its XML name', (name) => {
    expect(validate(`<root><${name}/></root>`, [`root.${name}`]).isValid).toBe(true);
    expect(validate('<root><child/></root>', [`root.${name}`]).isValid).toBe(false);
  });

  it('keeps toString and __toString element paths distinct', () => {
    expect(validate('<root><toString/></root>', ['root.__toString']).isValid).toBe(false);
    expect(validate('<root><__toString/></root>', ['root.toString']).isValid).toBe(false);
    expect(
      validate('<root><toString/><__toString/></root>', ['root.toString', 'root.__toString'])
        .isValid,
    ).toBe(true);
  });

  it('matches nested original names in repeated elements', () => {
    expect(
      validate(
        '<root><toString><valueOf>First</valueOf></toString><toString><valueOf>Second</valueOf></toString></root>',
        ['root.toString.0.valueOf', 'root.toString.1.valueOf'],
      ).isValid,
    ).toBe(true);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'retains parser rejection of %s element names',
    (name) => {
      expect(validate(`<root><${name}>value</${name}></root>`).isValid).toBe(false);
    },
  );
});
