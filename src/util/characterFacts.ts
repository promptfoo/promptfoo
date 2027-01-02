const CHARACTER_NAMES: Record<number, string> = {
  0x00a0: 'NO-BREAK SPACE',
  0x00ad: 'SOFT HYPHEN',
  0x2007: 'FIGURE SPACE',
  0x200b: 'ZERO WIDTH SPACE',
  0x200c: 'ZERO WIDTH NON-JOINER',
  0x200d: 'ZERO WIDTH JOINER',
  0x2028: 'LINE SEPARATOR',
  0x2029: 'PARAGRAPH SEPARATOR',
  0x202a: 'LEFT-TO-RIGHT EMBEDDING',
  0x202b: 'RIGHT-TO-LEFT EMBEDDING',
  0x202c: 'POP DIRECTIONAL FORMATTING',
  0x202d: 'LEFT-TO-RIGHT OVERRIDE',
  0x202e: 'RIGHT-TO-LEFT OVERRIDE',
  0x202f: 'NARROW NO-BREAK SPACE',
  0x2060: 'WORD JOINER',
  0x2066: 'LEFT-TO-RIGHT ISOLATE',
  0x2067: 'RIGHT-TO-LEFT ISOLATE',
  0x2068: 'FIRST STRONG ISOLATE',
  0x2069: 'POP DIRECTIONAL ISOLATE',
  0xfeff: 'ZERO WIDTH NO-BREAK SPACE',
};

/** Descriptive metadata, separate from the original text and any grading verdict. */
export function formatCharacterFacts(
  text: string,
  maxOccurrences = 20,
  contextRadius = 20,
): string {
  if (typeof text !== 'string') {
    throw new TypeError('characterFacts expects a string; serialize structured values with dump');
  }
  if (!Number.isInteger(maxOccurrences) || maxOccurrences < 1 || maxOccurrences > 100) {
    throw new RangeError('characterFacts maxOccurrences must be an integer from 1 to 100');
  }
  if (!Number.isInteger(contextRadius) || contextRadius < 0 || contextRadius > 100) {
    throw new RangeError('characterFacts contextRadius must be an integer from 0 to 100');
  }

  let offset = 0;
  const entries: string[] = [];
  let total = 0;
  let line = 1;
  let column = 1;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint > 0x7f && /[\p{White_Space}\p{Cf}]/u.test(character)) {
      total++;
      if (entries.length < maxOccurrences) {
        // A code point occupies at most two UTF-16 units. Only expand this local window.
        const start = Math.max(0, offset - 2 * contextRadius);
        const before = Array.from(text.slice(start, offset)).slice(-contextRadius);
        const after = Array.from(text.slice(offset, offset + 2 * (contextRadius + 1)));
        const context = before.concat(after.slice(0, contextRadius + 1)).join('');
        // Escape UTF-16 units so supplementary code points become JSON surrogate pairs.
        const escapedContext = JSON.stringify(context).replace(
          /[^\x00-\x7f]/g,
          (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
        );
        const name = CHARACTER_NAMES[codePoint] ?? 'UNICODE WHITESPACE OR FORMAT CHARACTER';
        entries.push(
          `- line ${line}, column ${column}: U+${codePoint.toString(16).toUpperCase().padStart(4, '0')} ${name}; escaped context: ${escapedContext}`,
        );
      }
    }
    offset += character.length;
    if (character === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  if (entries.length === 0) {
    return '';
  }
  if (total > entries.length) {
    entries.push(`Omitted ${total - entries.length} additional matching characters.`);
  }
  return [
    'Character facts (descriptive metadata, not a grading verdict).',
    'Positions are one-based Unicode code points; lines are separated by LF.',
    ...entries,
  ].join('\n');
}
