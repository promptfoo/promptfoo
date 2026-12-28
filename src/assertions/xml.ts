import { XMLParser } from 'fast-xml-parser';
import { SaxesParser } from 'saxes';

import type { AssertionParams, GradingResult } from '../types/index';

type XmlTag =
  | { kind: 'opening'; start: number; end: number; name: string; selfClosing: boolean }
  | { kind: 'closing'; start: number; end: number; name: string }
  | { kind: 'declaration'; start: number; end: number };

type OpenXmlTag = { name: string; start: number };
type XmlCandidate = { start: number; end: number; parentStart?: number };

// XML 1.0 (Fifth Edition), productions [4] and [4a]. Sticky matching starts
// exactly at the tag name and reports the end in UTF-16 code units.
const nameStart =
  ':A-Z_a-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02ff\u0370-\u037d\u037f-\u1fff' +
  '\u200c-\u200d\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd' +
  '\u{10000}-\u{effff}';
const nameChar = `${nameStart}.0-9\u00b7\u0300-\u036f\u203f-\u2040-`;
const xmlName = new RegExp(`[${nameStart}][${nameChar}]*`, 'uy');

function readXmlName(input: string, start: number): { name: string; end: number } | undefined {
  xmlName.lastIndex = start;
  const match = xmlName.exec(input);
  return match ? { name: match[0], end: xmlName.lastIndex } : undefined;
}

function hasDoctypeInternalSubset(doctype: string): boolean {
  let quote: string | undefined;
  for (let index = 0; index < doctype.length; index++) {
    const char = doctype[index];
    if (quote) {
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '[') {
      return true;
    }
  }

  return false;
}

function isXmlWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function skipXmlWhitespace(input: string, start: number): number {
  let index = start;
  while (isXmlWhitespace(input[index])) {
    index++;
  }
  return index;
}

function readQuotedLiteral(
  input: string,
  start: number,
): { value: string; end: number } | undefined {
  const quote = input[start];
  if (quote !== '"' && quote !== "'") {
    return undefined;
  }

  const closingQuote = input.indexOf(quote, start + 1);
  if (closingQuote === -1) {
    return undefined;
  }

  return {
    value: input.slice(start + 1, closingQuote),
    end: closingQuote + 1,
  };
}

function isValidPublicId(value: string): boolean {
  return /^[\x20\r\na-zA-Z0-9'()+,./:=?;!*#@$_%-]*$/.test(value);
}

function isValidSystemId(value: string): boolean {
  return !value.includes('#');
}

function preserveExternalEntityReferences(parser: SaxesParser): void {
  const entities = parser.ENTITIES;
  parser.ENTITIES = new Proxy(entities, {
    get(target, property, receiver) {
      if (
        typeof property === 'string' &&
        readXmlName(property, 0)?.end === property.length &&
        !Reflect.has(target, property)
      ) {
        return `&${property};`;
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

function hasValidSystemLiteral(input: string, start: number): boolean {
  const literalStart = skipXmlWhitespace(input, start);
  if (literalStart === start) {
    return false;
  }
  const literal = readQuotedLiteral(input, literalStart);
  return Boolean(
    literal &&
      isValidSystemId(literal.value) &&
      skipXmlWhitespace(input, literal.end) === input.length,
  );
}

function isWellFormedDoctype(doctype: string): boolean {
  let index = skipXmlWhitespace(doctype, 0);
  if (index === 0) {
    return false;
  }

  const name = readXmlName(doctype, index);
  if (!name) {
    return false;
  }

  index = name.end;
  const externalIdStart = skipXmlWhitespace(doctype, index);
  if (externalIdStart === doctype.length) {
    return true;
  }
  if (externalIdStart === index) {
    return false;
  }
  index = externalIdStart;

  if (doctype.startsWith('SYSTEM', index)) {
    return hasValidSystemLiteral(doctype, index + 'SYSTEM'.length);
  }

  if (doctype.startsWith('PUBLIC', index)) {
    index += 'PUBLIC'.length;
    const publicLiteralStart = skipXmlWhitespace(doctype, index);
    if (publicLiteralStart === index) {
      return false;
    }
    const publicLiteral = readQuotedLiteral(doctype, publicLiteralStart);
    if (!publicLiteral || !isValidPublicId(publicLiteral.value)) {
      return false;
    }
    return hasValidSystemLiteral(doctype, publicLiteral.end);
  }

  return false;
}

function hasDoctypeExternalSubset(doctype: string): boolean {
  const name = readXmlName(doctype, skipXmlWhitespace(doctype, 0));
  if (!name) {
    return false;
  }

  const externalIdStart = skipXmlWhitespace(doctype, name.end);
  return (
    doctype.startsWith('SYSTEM', externalIdStart) || doctype.startsWith('PUBLIC', externalIdStart)
  );
}

function findTagEnd(input: string, start: number): number {
  let quote: string | undefined;

  for (let i = start + 1; i < input.length; i++) {
    const char = input[i];

    if (quote) {
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '<') {
      return -1;
    } else if (char === '>') {
      return i;
    }
  }

  return -1;
}

function findDelimitedDeclarationEnd(input: string, start: number, delimiter: string): number {
  for (let i = start; i <= input.length - delimiter.length; i++) {
    if (input.startsWith(delimiter, i)) {
      return i + delimiter.length - 1;
    }
  }

  return input.length - 1;
}

function findDeclarationEnd(input: string, start: number): number {
  if (input.startsWith('<!--', start)) {
    return findDelimitedDeclarationEnd(input, start + 4, '-->');
  }

  if (input.startsWith('<![CDATA[', start)) {
    return findDelimitedDeclarationEnd(input, start + 9, ']]>');
  }

  let quote: string | undefined;
  let bracketDepth = 0;

  for (let i = start + 2; i < input.length; i++) {
    const char = input[i];

    if (quote) {
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '<' && bracketDepth > 0) {
      if (input.startsWith('<!--', i)) {
        i = findDelimitedDeclarationEnd(input, i + 4, '-->');
      } else if (input.startsWith('<?', i)) {
        i = findProcessingInstructionEnd(input, i);
      }
    } else if (char === '[') {
      bracketDepth++;
    } else if (char === ']' && bracketDepth > 0) {
      bracketDepth--;
    } else if (char === '>' && bracketDepth === 0) {
      return i;
    }
  }

  return input.length - 1;
}

function findProcessingInstructionEnd(input: string, start: number): number {
  return findDelimitedDeclarationEnd(input, start + 2, '?>');
}

function isSelfClosingTag(input: string, start: number, end: number): boolean {
  let lastNonWhitespace = end - 1;
  while (lastNonWhitespace > start && /\s/.test(input[lastNonWhitespace])) {
    lastNonWhitespace--;
  }
  return input[lastNonWhitespace] === '/';
}

function readXmlTag(input: string, start: number): XmlTag | undefined {
  const nextChar = input[start + 1];

  if (nextChar === undefined) {
    return undefined;
  }

  if (nextChar === '!') {
    return { kind: 'declaration', start, end: findDeclarationEnd(input, start) };
  }

  if (nextChar === '?') {
    return { kind: 'declaration', start, end: findProcessingInstructionEnd(input, start) };
  }

  if (nextChar === '/') {
    const name = readXmlName(input, start + 2);
    if (!name) {
      return undefined;
    }

    const end = findTagEnd(input, start);
    return end === -1 ? undefined : { kind: 'closing', start, end, name: name.name };
  }

  const name = readXmlName(input, start + 1);
  if (!name) {
    return undefined;
  }

  const end = findTagEnd(input, start);
  if (end === -1) {
    return undefined;
  }

  return {
    kind: 'opening',
    start,
    end,
    name: name.name,
    selfClosing: isSelfClosingTag(input, start, end),
  };
}

function groupXmlCandidates(candidates: XmlCandidate[]): XmlCandidate[][] {
  const byParent = new Map<number | undefined, XmlCandidate[]>();
  const candidateStarts = new Set(candidates.map((candidate) => candidate.start));

  for (const candidate of candidates) {
    // A complete parent supplies the root for its descendants' required paths.
    if (candidate.parentStart !== undefined && candidateStarts.has(candidate.parentStart)) {
      continue;
    }
    const siblings = byParent.get(candidate.parentStart);
    if (siblings) {
      siblings.push(candidate);
    } else {
      byParent.set(candidate.parentStart, [candidate]);
    }
  }

  // Siblings are already in source order because extraction records each at its closing tag.
  return Array.from(byParent.values());
}

function extractXmlCandidates(outputString: string): XmlCandidate[][] {
  const stack: OpenXmlTag[] = [];
  const candidates: XmlCandidate[] = [];
  let prologStart: number | undefined;

  for (let i = 0; i < outputString.length; i++) {
    const char = outputString[i];
    if (char !== '<') {
      // XML 1.1 also normalizes NEL and line separator to line breaks.
      if (
        prologStart !== undefined &&
        !isXmlWhitespace(char) &&
        char !== '\u0085' &&
        char !== '\u2028'
      ) {
        prologStart = undefined;
      }
      continue;
    }

    const tag = readXmlTag(outputString, i);
    if (!tag) {
      continue;
    }

    if (tag.kind === 'declaration') {
      if (
        outputString.startsWith('<!DOCTYPE', i) ||
        (outputString.startsWith('<?', i) &&
          readXmlName(outputString, i + 2)?.name.toLowerCase() === 'xml')
      ) {
        // An earlier unclosed tag can leave the next document inside the scanner's stack.
        prologStart ??= i;
      }
    } else if (tag.kind === 'opening') {
      const start = prologStart ?? tag.start;
      prologStart = undefined;
      if (tag.selfClosing) {
        candidates.push({
          start,
          end: tag.end + 1,
          parentStart: stack[stack.length - 1]?.start,
        });
      } else {
        stack.push({ name: tag.name, start });
      }
    } else if (tag.kind === 'closing') {
      prologStart = undefined;
      const openTag = stack[stack.length - 1];
      if (openTag?.name === tag.name) {
        stack.pop();
        candidates.push({
          start: openTag.start,
          end: tag.end + 1,
          parentStart: stack[stack.length - 1]?.start,
        });
      } else {
        stack.length = 0;
      }
    }

    i = tag.end;
  }

  return groupXmlCandidates(candidates);
}

function hasElementPath(value: unknown, path: string[]): boolean {
  let current = value;

  for (const key of path) {
    if (current === null || typeof current !== 'object') {
      return false;
    }

    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || String(index) !== key) {
        return false;
      }

      if (current[index] === undefined) {
        return false;
      }

      current = current[index];
      continue;
    }

    const record = current as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      return false;
    }

    current = record[key];
  }

  return true;
}

function checkPaths(document: Record<string, unknown>, required: string[] = []) {
  const missing = required.filter((path) => !hasElementPath(document, path.split('.')));
  return missing.length
    ? { isValid: false, reason: `XML is missing required elements: ${missing.join(', ')}` }
    : { isValid: true, reason: 'XML is valid and contains all required elements' };
}

function parseDocument(xmlString: string): Record<string, unknown> | string {
  // XMLParser.parse() is a lenient data extractor, so validate the entire
  // document with a well-formedness parser before extracting its values.
  let unsupportedReason: string | undefined;
  let standalone = false;
  try {
    const parser = new SaxesParser({ xmlns: true });
    parser.on('xmldecl', (declaration) => {
      standalone = declaration.standalone === 'yes';
    });
    parser.on('doctype', (doctype) => {
      if (hasDoctypeInternalSubset(doctype)) {
        unsupportedReason = 'DTD internal subsets are not supported by is-xml validation';
        throw new Error(unsupportedReason);
      }
      if (!isWellFormedDoctype(doctype)) {
        throw new Error('Malformed DOCTYPE declaration');
      }
      if (hasDoctypeExternalSubset(doctype) && !standalone) {
        preserveExternalEntityReferences(parser);
      }
    });
    parser.write(xmlString).close();
    return new XMLParser({
      ignoreAttributes: false,
      parseAttributeValue: true,
      onDangerousProperty: (name) => name,
    }).parse(xmlString);
  } catch (err) {
    // A populated `unsupportedReason` is a deliberate policy rejection, not a
    // parse failure, so report it without the "XML parsing failed" prefix.
    if (unsupportedReason) {
      return unsupportedReason;
    }
    const message = err instanceof Error ? err.message : String(err);
    return `XML parsing failed: ${message}`;
  }
}

export function validateXml(
  xmlString: string,
  requiredElements?: string[],
): { isValid: boolean; reason: string } {
  const document = parseDocument(xmlString);
  return typeof document === 'string'
    ? { isValid: false, reason: document }
    : checkPaths(document, requiredElements);
}

export function containsXml(
  outputString: string,
  requiredElements?: string[],
): { isValid: boolean; reason: string } {
  const candidateGroups = extractXmlCandidates(outputString);

  if (candidateGroups.length === 0) {
    return { isValid: false, reason: 'No XML content found in the output' };
  }

  for (const candidates of candidateGroups) {
    // Parse each document with its own prolog and namespaces. Combine only
    // successfully extracted roots, preserving indexed paths for repeated roots.
    const roots: Record<string, unknown> = Object.create(null);
    for (const { start, end } of candidates) {
      const document = parseDocument(outputString.slice(start, end));
      if (typeof document === 'string') {
        continue;
      }
      for (const [key, value] of Object.entries(document)) {
        const previous = roots[key];
        if (Array.isArray(previous)) {
          previous.push(value);
        } else {
          roots[key] = key in roots ? [previous, value] : value;
        }
      }
    }
    if (Object.keys(roots).length) {
      const result = checkPaths(roots, requiredElements);
      if (result.isValid) {
        return result;
      }
    }
  }

  return { isValid: false, reason: 'No valid XML content found matching the requirements' };
}

export const handleIsXml = ({
  assertion,
  renderedValue,
  outputString,
  inverse,
  baseType,
}: AssertionParams): GradingResult => {
  let requiredElements: string[] | undefined;
  if (typeof renderedValue === 'string') {
    requiredElements = renderedValue.split(',').map((el) => el.trim());
  } else if (Array.isArray(renderedValue) && renderedValue.length > 0) {
    requiredElements = renderedValue.map((element: { toString(): string }) => element.toString());
  } else if (
    renderedValue !== null &&
    typeof renderedValue === 'object' &&
    Object.keys(renderedValue).length > 0
  ) {
    if ('requiredElements' in renderedValue && Array.isArray(renderedValue.requiredElements)) {
      requiredElements = renderedValue.requiredElements.map((el) => el.toString());
    } else {
      throw new Error('xml assertion must contain a string, array value, or no value');
    }
  }

  const result = (baseType === 'is-xml' ? validateXml : containsXml)(
    outputString,
    requiredElements,
  );
  const pass = result.isValid !== inverse;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass ? 'Assertion passed' : result.reason,
    assertion,
  };
};
