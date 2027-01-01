// Bytes 0x80-0x9F of WinAnsiEncoding, the encoding declared for the Helvetica font.
const WIN_ANSI_HIGH = '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ';
const CHARACTERS_PER_FONT = 255;
// Helvetica's widest WinAnsi glyph (@) advances 1.015 em. For longer lines, use the
// mapped font whose explicit advances match the 90 half-em columns used for wrapping.
const HELVETICA_SAFE_LENGTH = Math.floor(45 / 1.015);
const WIDE_CHARACTER =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;
// Hebrew, Arabic and the scripts between them, without the digits, which run left to right.
const RIGHT_TO_LEFT =
  '[\\u0590-\\u065f\\u066a-\\u06ef\\u06fa-\\u08ff\\ufb1d-\\ufdff\\ufe70-\\ufefc]';
// The first letter of the line is right-to-left.
const STARTS_RIGHT_TO_LEFT = new RegExp(`^\\P{L}*(?=\\p{L})${RIGHT_TO_LEFT}`, 'u');
const LEFT_TO_RIGHT = `(?!${RIGHT_TO_LEFT})[\\p{L}\\p{N}]`;
const RIGHT_TO_LEFT_RUN = new RegExp(
  `${RIGHT_TO_LEFT}(?:(?:(?!${LEFT_TO_RIGHT})[^]|\\p{N})*${RIGHT_TO_LEFT})?`,
  'gu',
);
const LEFT_TO_RIGHT_RUN_OR_CHARACTER = new RegExp(
  `${LEFT_TO_RIGHT}(?:(?:(?!${RIGHT_TO_LEFT})[^])*${LEFT_TO_RIGHT})?|[^]`,
  'gu',
);
const MIRRORED = new Map(
  ['()', '[]', '{}', '<>', '«»'].flatMap(([open, close]) => [
    [open, close],
    [close, open],
  ]),
);

function getWinAnsiByte(char: string): number | undefined {
  const codePoint = char.codePointAt(0)!;
  // Readers show a WinAnsi soft hyphen (0xAD) as a visible hyphen, so it needs the Unicode font.
  if (codePoint < 0x80 || (codePoint >= 0xa0 && codePoint <= 0xff && codePoint !== 0xad)) {
    return codePoint;
  }
  const index = WIN_ANSI_HIGH.indexOf(char);
  return index === -1 ? undefined : 0x80 + index;
}

/**
 * Columns a character takes on a PDF line. East Asian characters and emoji are two wide, and
 * combining marks sit on the character before them.
 */
export function getPdfColumns(char: string): number {
  if (/\p{Mn}/u.test(char)) {
    return 0;
  }
  return WIDE_CHARACTER.test(char) ? 2 : 1;
}

/**
 * PDF text is stored in the order it appears on the page, left to right. Readers turn Arabic and
 * Hebrew back into reading order, so those runs are reversed here. Latin words and numbers inside
 * them keep their direction, and brackets are mirrored. This covers one level of nesting, not the
 * full Unicode bidirectional algorithm.
 */
function toVisualOrder(line: string): string {
  const reverse = (text: string) =>
    (text.match(LEFT_TO_RIGHT_RUN_OR_CHARACTER) ?? [])
      .reverse()
      .map((part) => MIRRORED.get(part) ?? part)
      .join('');
  return STARTS_RIGHT_TO_LEFT.test(line) ? reverse(line) : line.replace(RIGHT_TO_LEFT_RUN, reverse);
}

function toHex(value: number, digits: number): string {
  return value.toString(16).toUpperCase().padStart(digits, '0');
}

function toUtf16Hex(char: string): string {
  return char
    .split('')
    .map((unit) => toHex(unit.charCodeAt(0), 4))
    .join('');
}

/**
 * Writes text for a PDF content stream.
 *
 * Helvetica (F1) shows short WinAnsi lines. The characters of any other line are
 * spread over extra fonts of up to 255 characters each (F2, F3, ...). Those fonts name each glyph
 * after its code point, so readers can draw it, and carry a ToUnicode map, so readers can extract
 * it. They are not embedded: the glyphs come from the fonts available to the reader.
 */
export class PdfTextEncoder {
  private readonly characters = new Map<string, number>();

  showText(text: string): string {
    const bytes =
      text.length <= HELVETICA_SAFE_LENGTH ? Array.from(text, getWinAnsiByte) : undefined;
    if (bytes?.every((byte) => byte !== undefined)) {
      const literal = bytes
        .map((byte) =>
          byte < 0x80
            ? String.fromCharCode(byte).replace(/[\\()]/g, '\\$&')
            : `\\${byte.toString(8)}`,
        )
        .join('');
      return `(${literal}) Tj`;
    }

    const runs: { font: number; codes: string }[] = [];
    for (const char of toVisualOrder(text)) {
      const index = this.characters.get(char) ?? this.characters.size;
      this.characters.set(char, index);
      const font = 2 + Math.floor(index / CHARACTERS_PER_FONT);
      if (runs[runs.length - 1]?.font !== font) {
        runs.push({ font, codes: '' });
      }
      runs[runs.length - 1].codes += toHex((index % CHARACTERS_PER_FONT) + 1, 2);
    }
    return `${runs.map(({ font, codes }) => `/F${font} 12 Tf <${codes}> Tj`).join(' ')} /F1 12 Tf`;
  }

  /** The extra fonts as page resources and as PDF objects numbered from `firstId`. */
  getExtraFonts(firstId: number): { resources: string; objects: string[] } {
    const characters = [...this.characters.keys()];
    let resources = '';
    const objects: string[] = [];
    for (let start = 0; start < characters.length; start += CHARACTERS_PER_FONT) {
      const id = firstId + objects.length;
      resources += ` /F${2 + start / CHARACTERS_PER_FONT} ${id} 0 R`;
      objects.push(...getFontObjects(id, characters.slice(start, start + CHARACTERS_PER_FONT)));
    }
    return { resources, objects };
  }
}

function getFontObjects(id: number, characters: string[]): string[] {
  const glyphNames = characters.map((char) => {
    const codePoint = char.codePointAt(0)!;
    return codePoint > 0xffff ? `/u${toHex(codePoint, 5)}` : `/uni${toHex(codePoint, 4)}`;
  });
  const widths = characters.map((char) => getPdfColumns(char) * 500);
  const mappings: string[] = [];
  // A bfchar section holds at most 100 entries.
  for (let start = 0; start < characters.length; start += 100) {
    const section = characters.slice(start, start + 100);
    mappings.push(
      `${section.length} beginbfchar`,
      ...section.map((char, index) => `<${toHex(start + index + 1, 2)}> <${toUtf16Hex(char)}>`),
      'endbfchar',
    );
  }
  const toUnicode = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<00> <FF>',
    'endcodespacerange',
    ...mappings,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');

  return [
    `${id} 0 obj\n<< /Type /Font /Subtype /TrueType /BaseFont /ArialUnicodeMS /FirstChar 1 /LastChar ${characters.length} /Widths [${widths.join(' ')}] /FontDescriptor ${id + 1} 0 R /Encoding << /Type /Encoding /Differences [1 ${glyphNames.join(' ')}] >> /ToUnicode ${id + 2} 0 R >>\nendobj`,
    `${id + 1} 0 obj\n<< /Type /FontDescriptor /FontName /ArialUnicodeMS /Flags 32 /FontBBox [-1011 -330 2260 1078] /ItalicAngle 0 /Ascent 1069 /Descent -271 /CapHeight 716 /StemV 80 >>\nendobj`,
    `${id + 2} 0 obj\n<< /Length ${toUnicode.length} >>\nstream\n${toUnicode}\nendstream\nendobj`,
  ];
}
