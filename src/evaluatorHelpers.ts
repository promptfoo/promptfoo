import fs from 'fs/promises';
import * as path from 'path';

import cliState from './cliState';
import { getEnvBool } from './envars';
import { importModule } from './esm';
import { getPrompt as getHeliconePrompt } from './integrations/helicone';
import { getPrompt as getLangfusePrompt } from './integrations/langfuse';
import { getPrompt as getPortkeyPrompt } from './integrations/portkey';
import logger from './logger';
import { isPackagePath, loadFromPackage } from './providers/packageParser';
import { runPython } from './python/pythonUtils';
import telemetry from './telemetry';
import {
  type ApiProvider,
  type CompletedPrompt,
  type EvaluateResult,
  isApiProvider,
  type NunjucksFilterMap,
  type Prompt,
  type TestCase,
  type TestSuite,
  type UnifiedConfig,
  type VarValue,
} from './types/index';
import { isAudioFile, isImageFile, isJavascriptFile, isVideoFile } from './util/fileExtensions';
import { GRADING_PROVIDER_TYPE_KEYS, isProviderTypeMap } from './util/gradingProvider';
import { renderVarsInObject, setLoadedFileMimeTypes } from './util/index';
import invariant from './util/invariant';
import { filterFiniteScores } from './util/numeric';
import { loadOptionalPackage } from './util/optionalPackage';
import {
  extractRequiredVariablesFromTemplate,
  extractUnboundVariablesFromTemplate,
  extractVariablesFromExpression,
  extractVariablesFromTemplate,
  getNunjucksEngine,
  isNunjucksGlobal,
  templateLoadsExternalContext,
} from './util/templates';
import { transform } from './util/transform';
import { loadYaml } from './util/yamlLoad';

type FileMetadata = Record<string, { path: string; type: string; format?: string }>;

export async function extractTextFromPDF(pdfPath: string): Promise<string> {
  logger.debug(`Extracting text from PDF: ${pdfPath}`);
  try {
    const { PDFParse } = loadOptionalPackage<typeof import('pdf-parse')>('pdf-parse', '^2.4.5');
    const parser = new PDFParse({ data: await fs.readFile(pdfPath) });
    try {
      return (await parser.getText()).text.trim();
    } finally {
      await parser.destroy();
    }
  } catch (error) {
    throw new Error(
      `Failed to extract text from PDF ${pdfPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function resolveVariables(
  variables: Record<string, VarValue>,
  skipResolveVars?: string[],
  varsResolvedFromSkipped?: Set<string>,
): Record<string, VarValue> {
  let resolved: boolean;

  let iterations = 0;
  do {
    resolved = true;
    for (const key of Object.keys(variables)) {
      if (
        skipResolveVars?.includes(key) ||
        varsResolvedFromSkipped?.has(key) ||
        typeof variables[key] !== 'string'
      ) {
        continue;
      }
      const value = variables[key] as string;
      const match = firstUnprotectedPlaceholder(value);
      if (match) {
        const { placeholder, varName, index } = match;
        if (
          key !== varName &&
          Object.prototype.hasOwnProperty.call(variables, varName) &&
          variables[varName] !== undefined
        ) {
          // Splice at the reported index: replace() would hit an identical
          // placeholder inside an earlier {% raw %} block, and string
          // concatenation keeps `$&`-style sequences in the value literal.
          variables[key] =
            value.slice(0, index) +
            (variables[varName] as string) +
            value.slice(index + placeholder.length);
          if (skipResolveVars?.includes(varName) || varsResolvedFromSkipped?.has(varName)) {
            varsResolvedFromSkipped?.add(key);
          }
          resolved = false; // Indicate that we've made a replacement and should check again
        }
      }
    }
    iterations++;
  } while (!resolved && iterations < 5);

  return variables;
}

// Nunjucks tags accept a whitespace-control dash on either side
// ({%- raw -%}), so the scan cannot anchor on '{%' followed by whitespace.
const SIMPLE_PLACEHOLDER_REGEX = /\{\{\s*(\w+)\s*\}\}/g;
// Only quoted string literals joined by Nunjucks' concatenation operator are
// safe to render without treating the rest of a runtime value as source.
const PROTECTED_LITERAL_EXPRESSION_REGEX =
  /\{\{\s*(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")(?:\s*~\s*(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"))*\s*\}\}/;
const QUOTE_CHARACTERS = new Set(['"', "'"]);
const REGEX_PREFIX_KEYWORDS = new Set([
  'if',
  'elif',
  'not',
  'and',
  'or',
  'in',
  'is',
  'else',
  'with',
  'as',
  'return',
]);

function advanceQuoteState(
  ch: string,
  quote: string | null,
): { quote: string | null; escaped: boolean } {
  if (quote) {
    if (ch === '\\') {
      return { quote, escaped: true };
    }
    return { quote: ch === quote ? null : quote, escaped: false };
  }
  return { quote: ch, escaped: false };
}

type RegexLiteralEndTable = {
  normal: Int32Array;
  characterClass: Int32Array;
};

type RegexScanState = {
  table?: RegexLiteralEndTable;
  failed?: boolean;
};

// For each suffix and initial lexical state, record where the first unescaped
// slash outside a character class occurs. This is the same two-state scan as
// the original forward loop, evaluated once rather than restarted per `r/`.
function buildRegexLiteralEndTable(value: string): RegexLiteralEndTable {
  const normal = new Int32Array(value.length + 1);
  const characterClass = new Int32Array(value.length + 1);
  normal[value.length] = -1;
  characterClass[value.length] = -1;
  for (let pos = value.length - 1; pos >= 0; pos--) {
    const next = pos + 1;
    const ch = value[pos];
    if (ch === '\\') {
      const afterEscape = pos + 2;
      normal[pos] = afterEscape > value.length ? -1 : normal[afterEscape];
      characterClass[pos] = afterEscape > value.length ? -1 : characterClass[afterEscape];
    } else if (ch === '[') {
      normal[pos] = characterClass[next];
      characterClass[pos] = characterClass[next];
    } else if (ch === ']') {
      normal[pos] = normal[next];
      characterClass[pos] = normal[next];
    } else if (ch === '/') {
      normal[pos] = next;
      characterClass[pos] = characterClass[next];
    } else {
      normal[pos] = normal[next];
      characterClass[pos] = characterClass[next];
    }
  }
  return { normal, characterClass };
}

function regexLiteralEndAt(
  value: string,
  index: number,
  inExpression: boolean,
  scanState: RegexScanState,
): number | null {
  if (!inExpression || value[index] !== 'r' || value[index + 1] !== '/') {
    return null;
  }
  let previous = index - 1;
  while (previous >= 0 && /\s/.test(value[previous]!)) {
    previous--;
  }
  // A regex prefix can begin an expression, follow an operator, or follow a
  // keyword such as `not` or `if`, but not an identifier, literal, or closer.
  // Only the adjacent identifier token can affect that decision. Copying and
  // scanning the whole prefix here makes a regex-heavy array quadratic.
  let previousKeyword: string | undefined;
  if (previous >= 0 && /[A-Za-z]/.test(value[previous]!)) {
    let keywordStart = previous;
    while (keywordStart > 0 && /[A-Za-z0-9_]/.test(value[keywordStart - 1]!)) {
      keywordStart--;
    }
    previousKeyword = value.slice(keywordStart, previous + 1);
  }
  if (
    previous >= 0 &&
    !'{[(=~|:,!&?<>+-*/%'.includes(value[previous]!) &&
    !REGEX_PREFIX_KEYWORDS.has(previousKeyword ?? '')
  ) {
    return null;
  }
  if (scanState.failed) {
    const table = (scanState.table ??= buildRegexLiteralEndTable(value));
    const end = table.normal[index + 2];
    return end === -1 ? null : end;
  }
  let inCharacterClass = false;
  for (let end = index + 2; end < value.length; end++) {
    const ch = value[end];
    if (ch === '\\') {
      end++;
      continue;
    }
    if (ch === '[') {
      inCharacterClass = true;
    } else if (ch === ']') {
      inCharacterClass = false;
    } else if (ch === '/' && !inCharacterClass) {
      return end + 1;
    }
  }
  scanState.failed = true;
  return null;
}

type ExpressionLiteralState = {
  quote: string | null;
  handled: boolean;
  index: number;
};

function advanceExpressionLiteralState(
  value: string,
  index: number,
  active: boolean,
  inExpression: boolean,
  quote: string | null,
  regexScanState: RegexScanState,
  depths?: Int32Array,
  depth = 0,
): ExpressionLiteralState {
  if (!active) {
    return { quote, handled: false, index };
  }
  if (inExpression && !quote) {
    const regexEnd = regexLiteralEndAt(value, index, true, regexScanState);
    if (regexEnd !== null) {
      if (depths) {
        for (let cursor = index + 1; cursor < regexEnd; cursor++) {
          depths[cursor] = depth;
        }
      }
      return { quote: null, handled: true, index: regexEnd - 1 };
    }
  }
  if (quote || (inExpression && QUOTE_CHARACTERS.has(value[index]!))) {
    const next = advanceQuoteState(value[index]!, quote);
    if (next.escaped) {
      if (depths) {
        depths[index + 1] = depth;
      }
      return { quote: next.quote, handled: true, index: index + 1 };
    }
    return { quote: next.quote, handled: true, index };
  }
  return { quote, handled: false, index };
}

function advanceCommentState(
  value: string,
  index: number,
  inComment: boolean,
): { inComment: boolean; index: number } {
  const two = value.slice(index, index + 2);
  if (inComment) {
    return { inComment: two !== '#}', index: two === '#}' ? index + 1 : index };
  }
  return { inComment: two === '{#', index: two === '{#' ? index + 1 : index };
}

function rawSpanEndAt(
  index: number,
  rawSpans: Array<[number, number]>,
  rawIdx: number,
): number | null {
  if (rawIdx < rawSpans.length && index >= rawSpans[rawIdx][0]) {
    return rawSpans[rawIdx][1] - 1;
  }
  return null;
}

function advanceNestingDepth(two: string, depth: number): { depth: number; skipNext: boolean } {
  if (two === '{{' || two === '{%') {
    return { depth: depth + 1, skipNext: true };
  }
  if ((two === '}}' || two === '%}') && depth > 0) {
    return { depth: depth - 1, skipNext: true };
  }
  return { depth, skipNext: false };
}

function advanceBraceDepth(ch: string, two: string, depth: number): number | null {
  // Dictionary/object braces are expression structure, not an output-tag
  // closer. Quoted braces are handled before this helper is called.
  if (ch === '{' && two !== '{{' && two !== '{%') {
    return depth + 1;
  }
  if (ch === '}' && depth > 0) {
    return depth - 1;
  }
  return null;
}

type ExpressionDelimiterState = {
  inExpression: boolean;
  braceDepth: number;
  handled: boolean;
  skipNext: boolean;
};

function advanceExpressionDelimiterState(
  ch: string,
  two: string,
  inExpression: boolean,
  braceDepth: number,
): ExpressionDelimiterState {
  if (inExpression) {
    const nextBraceDepth = advanceBraceDepth(ch, two, braceDepth);
    if (nextBraceDepth !== null) {
      return { inExpression, braceDepth: nextBraceDepth, handled: true, skipNext: false };
    }
    if (braceDepth === 0 && (two === '}}' || two === '%}')) {
      return { inExpression: false, braceDepth, handled: true, skipNext: true };
    }
    return { inExpression, braceDepth, handled: false, skipNext: false };
  }
  if (two === '{{' || two === '{%') {
    return { inExpression: true, braceDepth: 0, handled: true, skipNext: true };
  }
  return { inExpression, braceDepth, handled: false, skipNext: false };
}

// Precompute nesting depth at every position in one forward scan.
// Depth is the number of unclosed {{ or {% delimiters before each character.
// A placeholder is nested (and must be left for the real render) when its
// opening position has depth > 0. Delimiters inside quoted strings and raw
// spans are literal text, not structure, so they do not affect depth.
function computeNestingDepths(
  value: string,
  rawSpans: Array<[number, number]> = collectRawSpans(value),
  literalPositions?: Uint8Array,
): Int32Array {
  const depths = new Int32Array(value.length + 1);
  let depth = 0;
  let braceDepth = 0;
  let quote: string | null = null;
  let rawIdx = 0;
  let inComment = false;
  const regexScanState: RegexScanState = {};
  for (let i = 0; i < value.length; i++) {
    depths[i] = depth;
    const rawEnd = rawSpanEndAt(i, rawSpans, rawIdx);
    if (rawEnd !== null) {
      i = rawEnd;
      rawIdx++;
      continue;
    }
    const ch = value[i];
    const two = value.substring(i, i + 2);
    if (depth === 0) {
      const comment = advanceCommentState(value, i, inComment);
      if (comment.inComment || inComment) {
        i = comment.index;
        inComment = comment.inComment;
        continue;
      }
      inComment = false;
    }
    const literal = advanceExpressionLiteralState(
      value,
      i,
      depth > 0,
      depth > 0,
      quote,
      regexScanState,
      depths,
      depth,
    );
    if (literal.handled) {
      literalPositions?.fill(1, i, literal.index + 1);
      quote = literal.quote;
      i = literal.index;
      continue;
    }
    if (depth > 0 && !quote) {
      const nextBraceDepth = advanceBraceDepth(ch, two, braceDepth);
      if (nextBraceDepth !== null) {
        braceDepth = nextBraceDepth;
        continue;
      }
    }
    if (i + 1 < value.length) {
      const next = advanceNestingDepth(two, depth);
      depth = next.depth;
      if (next.skipNext) {
        depths[i + 1] = depth;
        i++;
      }
    }
  }
  depths[value.length] = depth;
  return depths;
}

// Regex substitution cannot see Nunjucks structure, so a placeholder inside a
// {% raw %} block or nested in another {{ ... }} expression (say a quoted
// string literal) must be left for the real render pass; replacing it here
// would defeat the escape.
function firstUnprotectedPlaceholder(
  value: string,
): { placeholder: string; varName: string; index: number } | null {
  if (!value.includes('{{')) {
    return null;
  }
  const rawSpans = collectRawSpans(value);
  const depths = computeNestingDepths(value, rawSpans);
  let spanIdx = 0;
  for (const match of value.matchAll(SIMPLE_PLACEHOLDER_REGEX)) {
    const start = match.index;
    // Spans and matches are both ascending, so a moving index replaces the
    // per-match rescan of the span array (quadratic on many raw blocks).
    while (spanIdx < rawSpans.length && start >= rawSpans[spanIdx][1]) {
      spanIdx++;
    }
    if (spanIdx < rawSpans.length && start >= rawSpans[spanIdx][0]) {
      continue;
    }
    // Depth, not lastIndexOf: in `{{ '{{x}}' ~ '{{y}}' }}` the first quoted
    // pair opens and closes before the second one starts, so comparing the
    // last positions of '{{' and '}}' thinks the second is top-level. '{%'
    // counts the same way: inside a {% set ... %} tag a '{{x}}' can only be
    // a quoted literal, never a real placeholder.
    if (depths[start] > 0) {
      continue;
    }
    return { placeholder: match[0], varName: match[1]!, index: start };
  }
  return null;
}

// Mirror Nunjucks parseRaw: nested {% raw %} blocks are balanced, so a
// non-greedy regex that stops at the first {% endraw %} under-covers. An
// unterminated block still swallows everything through the last raw/endraw
// token as literal text; content after that token parses normally.
// Raw markers inside single- or double-quoted strings are literal text, not
// real block tags, so they are ignored.
function collectRawSpans(value: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let depth = 0;
  let spanStart = 0;
  let lastTokenEnd = 0;
  let braceDepth = 0;
  let quote: string | null = null;
  let inExpression = false;
  let inComment = false;
  const regexScanState: RegexScanState = {};
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const two = value.slice(i, i + 2);
    if (depth === 0 && !inExpression) {
      const comment = advanceCommentState(value, i, inComment);
      if (comment.inComment || inComment) {
        i = comment.index;
        inComment = comment.inComment;
        continue;
      }
      inComment = false;
    }
    const literal = advanceExpressionLiteralState(
      value,
      i,
      depth === 0,
      inExpression,
      quote,
      regexScanState,
    );
    if (literal.handled) {
      quote = literal.quote;
      i = literal.index;
      continue;
    }
    // Raw bodies are always literal. Quotes and comment delimiters only have
    // syntactic meaning in real expressions, tags, or comments outside them.
    const rawMatch = ch === '{' ? /^\{%-?\s*(raw|endraw)\s*-?%\}/.exec(value.slice(i)) : null;
    if (rawMatch) {
      const tokenEnd = i + rawMatch[0].length;
      if (rawMatch[1] === 'raw') {
        if (depth === 0) {
          spanStart = i;
        }
        depth++;
        lastTokenEnd = tokenEnd;
      } else if (depth > 0) {
        depth--;
        lastTokenEnd = tokenEnd;
        if (depth === 0) {
          spans.push([spanStart, tokenEnd]);
        }
      }
      i = tokenEnd - 1; // loop will i++
      continue;
    }
    if (depth === 0 && !quote) {
      const expression = advanceExpressionDelimiterState(ch, two, inExpression, braceDepth);
      if (expression.handled) {
        inExpression = expression.inExpression;
        braceDepth = expression.braceDepth;
        if (expression.skipNext) {
          i++;
        }
        continue;
      }
    }
  }
  if (depth > 0) {
    spans.push([spanStart, lastTokenEnd]);
  }
  return spans;
}

// Nunjucks comments produce no output, but only outside raw spans and quoted
// expressions. Track them separately so decoding never renders surrounding data.
function collectCommentSpans(value: string, includeUnterminated = false): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const rawSpans = collectRawSpans(value);
  let rawIdx = 0;
  let commentStart: number | null = null;
  let inExpression = false;
  let braceDepth = 0;
  let quote: string | null = null;
  const regexScanState: RegexScanState = {};
  for (let i = 0; i < value.length; i++) {
    const rawEnd = rawSpanEndAt(i, rawSpans, rawIdx);
    if (rawEnd !== null) {
      i = rawEnd;
      rawIdx++;
      continue;
    }
    const ch = value[i];
    const two = value.slice(i, i + 2);
    if (commentStart !== null) {
      if (two === '#}') {
        spans.push([commentStart, i + 2]);
        commentStart = null;
        i++;
      }
      continue;
    }
    const literal = advanceExpressionLiteralState(
      value,
      i,
      true,
      inExpression,
      quote,
      regexScanState,
    );
    if (literal.handled) {
      quote = literal.quote;
      i = literal.index;
      continue;
    }
    if (!quote) {
      const expression = advanceExpressionDelimiterState(ch, two, inExpression, braceDepth);
      if (expression.handled) {
        inExpression = expression.inExpression;
        braceDepth = expression.braceDepth;
        if (expression.skipNext) {
          i++;
        }
        continue;
      }
    }
    if (!inExpression && two === '{#') {
      commentStart = i;
      i++;
      continue;
    }
  }
  if (includeUnterminated && commentStart !== null) {
    spans.push([commentStart, value.length]);
  }
  return spans;
}

// Only the explicit escape forms need a separate value render on paths that
// historically supplied variables as data. A plain {{...}} in a CSV or file
// value is not, by itself, an opt-in to evaluate that value as template source.
function hasProtectedLiteralSyntax(value: string): boolean {
  if (!value.includes('{{') && !value.includes('{%') && !value.includes('{#')) {
    return false;
  }
  return (
    collectRawSpans(value).length > 0 ||
    collectCommentSpans(value).length > 0 ||
    PROTECTED_LITERAL_EXPRESSION_REGEX.test(value)
  );
}

// Apply replacements in one forward pass. Besides avoiding repeated string
// copies, the cursor also makes overlapping spans harmless: the outer span
// already owns that part of the input.
function mapSpans(
  value: string,
  spans: Array<[number, number]>,
  replacementFor: (start: number, end: number) => string,
): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start < cursor) {
      continue;
    }
    chunks.push(value.slice(cursor, start), replacementFor(start, end));
    cursor = end;
  }
  chunks.push(value.slice(cursor));
  return chunks.join('');
}

function rawSpanLiteralContent(value: string, start: number, end: number): string {
  const span = value.slice(start, end);
  const opener = /^\{%-?\s*raw\s*-?%\}/.exec(span);
  if (!opener) {
    return span;
  }
  let depth = 1;
  for (let i = opener[0].length; i < span.length; i++) {
    const token = /^\{%-?\s*(raw|endraw)\s*-?%\}/.exec(span.slice(i));
    if (!token) {
      continue;
    }
    if (token[1] === 'raw') {
      depth++;
    } else {
      depth--;
      if (depth === 0) {
        return span.slice(opener[0].length, i);
      }
    }
    i += token[0].length - 1;
  }
  return span.slice(opener[0].length);
}

function decodeProtectedLiteralFragments(
  value: string,
  renderLiteral: (template: string) => string,
): string {
  const rawSpans = collectRawSpans(value);
  const rawStarts = new Set(rawSpans.map(([start]) => start));
  const commentSpans = collectCommentSpans(value, true);
  const commentStarts = new Set(commentSpans.map(([start]) => start));
  const protectedSpans: Array<[number, number]> = [...rawSpans, ...commentSpans];
  const nestingDepths = computeNestingDepths(value, rawSpans);
  let rawIdx = 0;
  for (const match of value.matchAll(new RegExp(PROTECTED_LITERAL_EXPRESSION_REGEX, 'g'))) {
    if (nestingDepths[match.index] > 0) {
      continue;
    }
    while (rawIdx < rawSpans.length && match.index >= rawSpans[rawIdx][1]) {
      rawIdx++;
    }
    if (rawIdx < rawSpans.length && match.index >= rawSpans[rawIdx][0]) {
      continue;
    }
    protectedSpans.push([match.index, match.index + match[0].length]);
  }
  protectedSpans.sort((left, right) => left[0] - right[0]);
  return mapSpans(value, protectedSpans, (start, end) => {
    if (commentStarts.has(start)) {
      const comment = value.slice(start, end);
      return comment.endsWith('#}') ? '' : comment;
    }
    return rawStarts.has(start)
      ? rawSpanLiteralContent(value, start, end)
      : renderLiteral(value.slice(start, end));
  });
}

// Only the non-JSON fallback historically rendered every value as source.
function shouldRenderAllVarTemplates(
  promptRaw: string,
  basePrompt: string,
  jsonAutoescapeDisabled: boolean,
): boolean {
  if (/^(portkey|langfuse|helicone):\/\//.test(promptRaw) || jsonAutoescapeDisabled) {
    return false;
  }
  try {
    JSON.parse(basePrompt);
    return false;
  } catch {
    return true;
  }
}

function collectPromptReferencedVars(
  basePrompt: string,
  vars: Record<string, VarValue>,
  nunjucksFilters?: NunjucksFilterMap,
): Set<string> {
  const referenced = new Set<string>();
  // Includes/imports can read variables that never appear in the outer AST.
  // Conservatively treat every supplied value as used rather than suppressing
  // a render error in an unseen dependency.
  if (templateLoadsExternalContext(basePrompt)) {
    return new Set(Object.keys(vars));
  }
  const pending = extractUnboundVariablesFromTemplate(basePrompt, nunjucksFilters);
  if (!pending) {
    return new Set(Object.keys(vars));
  }
  while (pending.length > 0) {
    const key = pending.pop()!;
    if (
      !key ||
      referenced.has(key) ||
      (['env', 'range'].includes(key) && vars[key] === undefined)
    ) {
      continue;
    }
    referenced.add(key);
    const value = vars[key];
    if (typeof value !== 'string') {
      continue;
    }
    if (templateLoadsExternalContext(value)) {
      return new Set(Object.keys(vars));
    }
    const dependencies = extractUnboundVariablesFromTemplate(value, nunjucksFilters);
    if (!dependencies) {
      return new Set(Object.keys(vars));
    }
    for (const dependency of dependencies) {
      pending.push(dependency);
    }
  }
  return referenced;
}

// Utility: Detect partial/unclosed Nunjucks tags and wrap in {% raw %} if needed
function autoWrapRawIfPartialNunjucks(prompt: string): string {
  // Detects any occurrence of an opening Nunjucks tag without a matching close
  // e.g. "{%" or "{{" not followed by a closing "%}" or "}}"
  const hasPartialTag = /({%[^%]*$|{{[^}]*$|{#[^#]*$)/m.test(prompt);
  const alreadyWrapped =
    /{\%-?\s*raw\s*-?\%}/.test(prompt) && /{\%-?\s*endraw\s*-?\%}/.test(prompt);
  if (hasPartialTag && !alreadyWrapped) {
    return `{% raw %}${prompt}{% endraw %}`;
  }
  return prompt;
}

function referencesUndefinedVariables(
  template: string,
  vars: Record<string, VarValue>,
  nunjucksFilters?: NunjucksFilterMap,
): boolean {
  // Plain data needs no structural scan at all. This fast path is important for
  // large file-backed values on the full-render path: allocating a depth entry
  // per character would otherwise dominate both time and memory.
  if (!template.includes('{{') && !template.includes('{%') && !template.includes('{#')) {
    return false;
  }
  // Raw spans are literal text, not references: {% raw %}{{x}}{% endraw %}
  // cannot count x as a dependency, or this guard would skip the very render
  // pass that resolves the raw block.
  const spans = collectRawSpans(template);
  let scrubbed = mapSpans(template, spans, () => '');
  scrubbed = mapSpans(scrubbed, collectCommentSpans(scrubbed), () => '');
  // Keep quoted placeholders intact. The AST walker treats Literal values as
  // data rather than variable reads, and switch selection depends on their exact
  // contents. Deleting those literals can select a different execution branch.
  const unboundReferences = extractRequiredVariablesFromTemplate(scrubbed, nunjucksFilters);
  if (unboundReferences) {
    return unboundReferences.some(
      (variableName) =>
        !isNunjucksGlobal(variableName) &&
        (!Object.prototype.hasOwnProperty.call(vars, variableName) ||
          vars[variableName] === undefined),
    );
  }
  // Parse-failure fallback. Keep the conservative regex/RHS analysis below for
  // malformed templates; valid templates use the same scope walker as reference
  // collection so a set target is bound only after its initializer is read.
  // Names bound by {% set ... %} inside the template are local bindings, not
  // external dependencies; the extractor has no notion of them. But the RHS
  // of a set can reference external variables, so those still count.
  const defined = new Set<string>();
  for (const match of scrubbed.matchAll(
    /\{%\s*(?:-\s*)?for\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+in\s+/g,
  )) {
    for (const name of match[1]!.split(/\s*,\s*/)) {
      defined.add(name);
    }
  }
  const setRhsVars: string[] = [];
  for (const match of scrubbed.matchAll(/\{%\s*(?:-\s*)?set\s+([A-Za-z_]\w*)\s*=([^%]+)%\}/g)) {
    defined.add(match[1]!);
    // Parse the RHS once and collect real expression references from its AST.
    // A parse failure keeps the previous conservative identifier fallback.
    // The greedy [^%] boundary avoids the lazy-RHS/trailing-whitespace
    // backtracking ambiguity; remove the optional whitespace-control dash here.
    const rhsSource = (match[2] || '').trimEnd();
    const rhs = (rhsSource.endsWith('-') ? rhsSource.slice(0, -1) : rhsSource).trimEnd();
    const references = extractVariablesFromExpression(`{{ ${rhs} }}`);
    for (const reference of references ?? rhs.match(/[A-Za-z_]\w*/g) ?? []) {
      setRhsVars.push(reference);
    }
  }
  // Also handle set without explicit RHS extraction (e.g. {% set local %}).
  for (const match of scrubbed.matchAll(/\{%\s*(?:-\s*)?set\s+([A-Za-z_]\w*)\s*-?%\}/g)) {
    defined.add(match[1]!);
  }
  return [...extractVariablesFromTemplate(scrubbed), ...setRhsVars].some((variableName) => {
    const rootVariableName = /^([A-Za-z_]\w*)/.exec(variableName)?.[1];
    return Boolean(
      rootVariableName &&
        !isNunjucksGlobal(rootVariableName) &&
        !defined.has(rootVariableName) &&
        (!Object.prototype.hasOwnProperty.call(vars, rootVariableName) ||
          vars[rootVariableName] === undefined),
    );
  });
}

/**
 * Collects metadata about file variables in the vars object.
 * @param vars The variables object containing potential file references
 * @returns An object mapping variable names to their file metadata
 */
export function collectFileMetadata(
  vars: Record<string, VarValue>,
  literalVars?: string[],
): FileMetadata {
  const fileMetadata: FileMetadata = {};

  for (const [varName, value] of Object.entries(vars)) {
    if (
      !literalVars?.includes(varName) &&
      typeof value === 'string' &&
      value.startsWith('file://')
    ) {
      const filePath = path.resolve(cliState.basePath || '', value.slice('file://'.length));
      const fileExtension = filePath.split('.').pop() || '';

      if (isImageFile(filePath)) {
        fileMetadata[varName] = {
          path: value, // Keep the original file:// notation
          type: 'image',
          format: fileExtension,
        };
      } else if (isVideoFile(filePath)) {
        fileMetadata[varName] = {
          path: value,
          type: 'video',
          format: fileExtension,
        };
      } else if (isAudioFile(filePath)) {
        fileMetadata[varName] = {
          path: value,
          type: 'audio',
          format: fileExtension,
        };
      }
    }
  }

  return fileMetadata;
}

/**
 * Gets MIME type from file extension
 *
 * Supported formats:
 * - JPEG/JPG (image/jpeg)
 * - PNG (image/png)
 * - GIF (image/gif)
 * - WebP (image/webp)
 * - BMP (image/bmp)
 * - SVG (image/svg+xml)
 * - TIFF (image/tiff)
 * - ICO (image/x-icon)
 * - AVIF (image/avif)
 * - HEIC/HEIF (image/heic)
 *
 * @param extension File extension (with or without dot)
 * @returns MIME type string (defaults to image/jpeg for unknown formats)
 */
function getMimeTypeFromExtension(extension: string): string {
  const normalizedExt = extension.toLowerCase().replace(/^\./, '');
  const mimeTypes: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    bmp: 'image/bmp',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    ico: 'image/x-icon',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
  };
  return mimeTypes[normalizedExt] || 'image/jpeg';
}

/**
 * Detects MIME type from base64 magic numbers for additional accuracy
 *
 * Magic numbers (base64-encoded file signatures):
 * - JPEG: /9j/ (0xFFD8FF)
 * - PNG: iVBORw0KGgo (0x89504E47)
 * - GIF: R0lGODlh or R0lGODdh (GIF87a/GIF89a)
 * - WebP: UklGR (RIFF)
 * - BMP: Qk0 or Qk1 (BM)
 * - TIFF: SUkq or TU0A (II* or MM*)
 * - ICO: AAABAA (0x00000100)
 *
 * @param base64Data Base64 encoded image data
 * @returns MIME type string or null if format cannot be detected
 */
function detectMimeFromBase64(base64Data: string): string | null {
  // Check magic numbers at the start of base64 data
  if (base64Data.startsWith('/9j/')) {
    return 'image/jpeg';
  } else if (base64Data.startsWith('iVBORw0KGgo')) {
    return 'image/png';
  } else if (base64Data.startsWith('R0lGODlh') || base64Data.startsWith('R0lGODdh')) {
    return 'image/gif';
  } else if (base64Data.startsWith('UklGR')) {
    return 'image/webp';
  } else if (base64Data.startsWith('Qk0') || base64Data.startsWith('Qk1')) {
    return 'image/bmp';
  } else if (base64Data.startsWith('SUkq') || base64Data.startsWith('TU0A')) {
    return 'image/tiff';
  } else if (base64Data.startsWith('AAABAA')) {
    return 'image/x-icon';
  }
  // Return null if format cannot be detected - caller will log warning
  return null;
}

// Matches the whole name, so `pre_conversation_context` does not count.
const CONVERSATION_IDENTIFIER = /(?<![\p{ID_Continue}$])_conversation(?![\p{ID_Continue}$])/u;

/**
 * Whether the source of a prompt function contains `_conversation`. Source code cannot be parsed
 * as a template. Prompts loaded from files keep it in `raw`. Inline prompt objects may have it
 * only in `function`.
 */
export function promptFunctionUsesConversation(prompt: Pick<Prompt, 'raw' | 'function'>): boolean {
  return (
    Boolean(prompt.function) &&
    (CONVERSATION_IDENTIFIER.test(prompt.raw) ||
      CONVERSATION_IDENTIFIER.test(String(prompt.function)))
  );
}

/**
 * Renders a prompt template with variable substitution using Nunjucks.
 *
 * @param prompt - The prompt template to render
 * @param vars - Variables to substitute into the template
 * @param nunjucksFilters - Optional custom Nunjucks filters
 * @param provider - Optional API provider for context
 * @param skipRenderVars - Optional array of variable names to skip special loading and template
 *                         rendering for. This is critical for red team testing where injection
 *                         variables contain attack payloads (e.g., SSTI, XSS) that should NOT be
 *                         evaluated by Promptfoo before reaching the target.
 * @param options.literalFunctionResult Treat prompt function output as final when it can contain
 *                                      generated literal variables.
 * @returns The rendered prompt string
 */
export async function renderPrompt(
  prompt: Prompt,
  vars: Record<string, VarValue>,
  nunjucksFilters?: NunjucksFilterMap,
  provider?: ApiProvider,
  skipRenderVars?: string[],
  options?: { literalFunctionResult?: boolean },
): Promise<string> {
  const nunjucks = getNunjucksEngine();
  let inCustomFilter = false;
  for (const [name, filter] of Object.entries(nunjucksFilters ?? {})) {
    nunjucks.addFilter(name, function (this: unknown, ...args: unknown[]) {
      // Nunjucks drops the error cause. Restore the caller's state only on success,
      // so an outer filter can still handle a nested filter's error.
      const wasInFilter = inCustomFilter;
      inCustomFilter = true;
      const result = Reflect.apply(filter, this, args);
      inCustomFilter = wasInFilter;
      return result;
    });
  }
  const loadedMimeTypes = setLoadedFileMimeTypes(vars);

  let basePrompt = prompt.raw;
  // Check now, because a script variable or the prompt function can remove it from `vars`.
  const receivesConversation =
    prompt.function &&
    (Array.isArray(vars._conversation) ||
      (vars._conversation !== undefined && promptFunctionUsesConversation(prompt)));

  // Load files
  for (const [varName, value] of Object.entries(vars)) {
    if (skipRenderVars?.includes(varName)) {
      continue;
    }

    if (typeof value === 'string' && value.startsWith('file://')) {
      const basePath = cliState.basePath || '';
      const filePath = path.resolve(process.cwd(), basePath, value.slice('file://'.length));
      const fileExtension = filePath.split('.').pop();

      logger.debug(`Loading var ${varName} from file: ${filePath}`);
      if (isJavascriptFile(filePath)) {
        const javascriptOutput = (await (
          await importModule(filePath)
        )(varName, basePrompt, vars, provider)) as {
          output?: string;
          error?: string;
        };
        if (javascriptOutput.error) {
          throw new Error(`Error running ${filePath}: ${javascriptOutput.error}`);
        }
        if (typeof javascriptOutput.output !== 'string') {
          throw new Error(
            `Expected ${filePath} to return { output: string } but got ${javascriptOutput}`,
          );
        }
        vars[varName] = javascriptOutput.output;
      } else if (fileExtension === 'py') {
        const pythonScriptOutput = (await runPython(filePath, 'get_var', [
          varName,
          basePrompt,
          vars,
        ])) as { output?: unknown; error?: string };
        if (pythonScriptOutput.error) {
          throw new Error(`Error running Python script ${filePath}: ${pythonScriptOutput.error}`);
        }
        if (pythonScriptOutput.output == null) {
          throw new Error(`Python script ${filePath} did not return any output`);
        }
        invariant(
          typeof pythonScriptOutput.output === 'string',
          `pythonScriptOutput.output must be a string. Received: ${typeof pythonScriptOutput.output}`,
        );
        vars[varName] = pythonScriptOutput.output.trim();
      } else if (fileExtension === 'yaml' || fileExtension === 'yml') {
        vars[varName] = JSON.stringify(
          loadYaml(await fs.readFile(filePath, 'utf8')) as string | object,
        );
      } else if (fileExtension === 'pdf' && !getEnvBool('PROMPTFOO_DISABLE_PDF_AS_TEXT')) {
        telemetry.record('feature_used', {
          feature: 'extract_text_from_pdf',
        });
        vars[varName] = await extractTextFromPDF(filePath);
      } else if (
        (isImageFile(filePath) || isVideoFile(filePath) || isAudioFile(filePath)) &&
        !getEnvBool('PROMPTFOO_DISABLE_MULTIMEDIA_AS_BASE64')
      ) {
        const fileType = isImageFile(filePath)
          ? 'image'
          : isVideoFile(filePath)
            ? 'video'
            : 'audio';

        telemetry.record('feature_used', {
          feature: `load_${fileType}_as_base64`,
        });

        logger.debug(`Loading ${fileType} as base64: ${filePath}`);
        try {
          const fileBuffer = await fs.readFile(filePath);
          const base64Data = fileBuffer.toString('base64');

          if (fileType === 'image') {
            // For images, generate data URL with proper MIME type
            // Use extension first, then magic number detection for accuracy
            let mimeType = getMimeTypeFromExtension(path.extname(filePath));
            const extension = path.extname(filePath);
            const extensionWasUnknown = !extension || mimeType === 'image/jpeg';

            // For better accuracy, use magic number detection
            const detectedType = detectMimeFromBase64(base64Data);
            if (detectedType) {
              // Use detected type if available and different from extension-based guess
              if (detectedType !== mimeType) {
                logger.debug(
                  `Magic number detection overriding extension-based MIME type: ${detectedType} (was ${mimeType}) for ${filePath}`,
                );
                mimeType = detectedType;
              }
            } else if (extensionWasUnknown) {
              // Could not detect format and extension was unknown/ambiguous
              logger.warn(
                `Could not detect image format for ${filePath}, defaulting to image/jpeg. Supported formats: JPEG, PNG, GIF, WebP, BMP, TIFF, ICO, AVIF, HEIC, SVG`,
              );
            }

            vars[varName] = `data:${mimeType};base64,${base64Data}`;
          } else {
            // Keep existing behavior for video/audio files (raw base64)
            vars[varName] = base64Data;
            if (
              fileType === 'audio' &&
              fileExtension?.toLowerCase() === 'm4a' &&
              provider?.getAudioInputFormat?.() === 'google'
            ) {
              loadedMimeTypes.set(base64Data, 'audio/mp4');
              setLoadedFileMimeTypes(vars, loadedMimeTypes);
            }
          }
        } catch (error) {
          throw new Error(
            `Failed to load ${fileType} ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        vars[varName] = (await fs.readFile(filePath, 'utf8')).trim();
      }
    } else if (isPackagePath(value)) {
      const basePath = cliState.basePath || '';
      const requiredModule = await loadFromPackage(value, basePath);
      if (typeof requiredModule !== 'function') {
        throw new Error(
          `Variable source malformed: ${value} must export a function. Received: ${typeof requiredModule}`,
        );
      }

      const javascriptOutput = (await requiredModule(varName, basePrompt, vars, provider)) as {
        output?: string;
        error?: string;
      };
      if (javascriptOutput.error) {
        throw new Error(`Error running ${value}: ${javascriptOutput.error}`);
      }
      if (typeof javascriptOutput.output !== 'string') {
        throw new Error(
          `Expected ${value} to return { output: string } but got ${javascriptOutput}`,
        );
      }
      vars[varName] = javascriptOutput.output;
    }
  }

  // Apply prompt functions
  if (prompt.function) {
    const result = await prompt.function({ vars, provider });
    if (typeof result === 'string') {
      basePrompt = result;
    } else if (typeof result === 'object') {
      // Check if it's using the structured PromptFunctionResult format
      if ('prompt' in result) {
        basePrompt =
          typeof result.prompt === 'string' ? result.prompt : JSON.stringify(result.prompt);

        // Merge config if provided
        if (result.config) {
          if (options?.literalFunctionResult && Object.keys(result.config).length) {
            throw new Error(
              'Move dynamic prompt config to static config when using generated literal variables.',
            );
          }
          prompt.config = {
            ...(prompt.config || {}),
            ...result.config,
          };
        }
      } else {
        // Direct object/array format
        basePrompt = JSON.stringify(result);
      }
    } else {
      throw new Error(`Prompt function must return a string or object, got ${typeof result}`);
    }
    // The function had access to the raw payload. Rendering its output again could execute
    // attacker-supplied Nunjucks tags, even inside an otherwise valid JSON prompt.
    if (options?.literalFunctionResult) {
      return basePrompt;
    }
  }

  // Remove any trailing newlines from vars, as this tends to be a footgun for JSON prompts.
  for (const key of Object.keys(vars)) {
    if (typeof vars[key] === 'string' && !skipRenderVars?.includes(key)) {
      vars[key] = (vars[key] as string).replace(/\n$/, '');
    }
  }
  // Resolve variable mappings
  const varsResolvedFromSkipped = new Set<string>();
  resolveVariables(vars, skipRenderVars, varsResolvedFromSkipped);
  // The result can contain earlier model output, which must never run as a template.
  if (receivesConversation) {
    return basePrompt;
  }
  // The plain-text fallback already rendered every value before this pass was
  // hoisted. JSON, no-autoescape, and integration paths supplied values as data,
  // so they only pre-render the explicit literal escapes handled above.
  const jsonAutoescapeDisabled = getEnvBool('PROMPTFOO_DISABLE_JSON_AUTOESCAPE');
  const templatingDisabled = getEnvBool('PROMPTFOO_DISABLE_TEMPLATING');
  const renderAllVarTemplates = shouldRenderAllVarTemplates(
    prompt.raw,
    basePrompt,
    jsonAutoescapeDisabled,
  );
  // Determine which vars the resolved prompt actually references so render
  // failures on unused values can be suppressed without hiding errors on used ones.
  const promptReferencedVars = collectPromptReferencedVars(basePrompt, vars, nunjucksFilters);
  const renderedVars = Object.fromEntries(
    Object.entries(vars).map(([key, value]) => {
      if (
        typeof value !== 'string' ||
        skipRenderVars?.includes(key) ||
        varsResolvedFromSkipped.has(key)
      ) {
        return [key, value];
      }

      if (!renderAllVarTemplates && (templatingDisabled || !hasProtectedLiteralSyntax(value))) {
        return [key, value];
      }

      if (referencesUndefinedVariables(value, vars, nunjucksFilters)) {
        return [key, value];
      }

      // A value the prompt never references can still carry template-like
      // payload (say {% unknown %}) that Nunjucks cannot parse. Leave it
      // untouched instead of failing the eval. But if the prompt does
      // reference this value, a render failure is a real error the caller
      // must see rather than silently passing the raw template to the provider.
      try {
        if (!renderAllVarTemplates) {
          return [
            key,
            decodeProtectedLiteralFragments(value, (fragment) =>
              nunjucks.renderString(fragment, {}),
            ),
          ];
        }
        return [key, nunjucks.renderString(autoWrapRawIfPartialNunjucks(value), vars)];
      } catch (renderError) {
        if (promptReferencedVars.has(key)) {
          throw renderError;
        }
        return [key, value];
      }
    }),
  );
  // Third party integrations
  if (prompt.raw.startsWith('portkey://')) {
    const portKeyResult = await getPortkeyPrompt(
      prompt.raw.slice('portkey://'.length),
      renderedVars,
    );
    return JSON.stringify(portKeyResult.messages);
  } else if (prompt.raw.startsWith('langfuse://')) {
    const langfusePrompt = prompt.raw.slice('langfuse://'.length);

    let helper: string;
    let version: string | undefined;
    let label: string | undefined;
    let promptType: 'text' | 'chat' | undefined = 'text';

    // More robust parsing that handles @ in prompt IDs
    // Look for the last @ that's followed by a label pattern
    const labelMatch = langfusePrompt.match(/^(.+)@([^:@]+)(?::(.+))?$/);
    const versionMatch = langfusePrompt.match(/^([^:]+):([^:]+)(?::(.+))?$/);

    if (labelMatch) {
      // Label-based syntax: prompt-id@label or prompt-id@label:type
      helper = labelMatch[1];
      label = labelMatch[2];
      if (labelMatch[3]) {
        promptType = labelMatch[3] as 'text' | 'chat';
      }
    } else if (versionMatch) {
      // Version/label syntax: prompt-id:version-or-label or prompt-id:version-or-label:type
      helper = versionMatch[1];
      const versionOrLabel = versionMatch[2];

      // Auto-detect if it's a version (numeric) or label (string)
      if (/^\d+$/.test(versionOrLabel)) {
        // It's a numeric version
        version = versionOrLabel;
      } else {
        // It's a string, treat as label
        label = versionOrLabel;
        if (label === 'latest') {
          // 'latest' is always treated as a label, even though it could be ambiguous
          version = undefined;
        }
      }

      if (versionMatch[3]) {
        promptType = versionMatch[3] as 'text' | 'chat';
      }
    } else {
      // Simple prompt-id only
      helper = langfusePrompt;
    }

    if (promptType !== 'text' && promptType !== 'chat') {
      throw new Error(`Invalid Langfuse prompt type: ${promptType}. Must be 'text' or 'chat'.`);
    }

    const langfuseResult = await getLangfusePrompt(
      helper,
      renderedVars,
      promptType,
      version === undefined || version === 'latest' ? undefined : Number(version),
      label,
    );
    return langfuseResult;
  } else if (prompt.raw.startsWith('helicone://')) {
    const heliconePrompt = prompt.raw.slice('helicone://'.length);
    const [id, version] = heliconePrompt.split(':');
    const [majorVersion, minorVersion] = version ? version.split('.') : [undefined, undefined];
    const heliconeResult = await getHeliconePrompt(
      id,
      renderedVars,
      majorVersion === undefined ? undefined : Number(majorVersion),
      minorVersion === undefined ? undefined : Number(minorVersion),
    );
    return heliconeResult;
  }
  try {
    if (jsonAutoescapeDisabled) {
      // Pre-process: auto-wrap in {% raw %} if partial Nunjucks tags detected
      basePrompt = autoWrapRawIfPartialNunjucks(basePrompt);
      return nunjucks.renderString(basePrompt, renderedVars);
    }

    const parsed = JSON.parse(basePrompt);
    // The _raw_ prompt is valid JSON. That means that the user likely wants to substitute vars _within_ the JSON itself.
    // Recursively walk the JSON structure. If we find a string, render it with nunjucks.
    return JSON.stringify(renderVarsInObject(parsed, renderedVars, nunjucks), null, 2);
  } catch (error) {
    // Retrying with the whole prompt would run the failed custom filter again.
    if (inCustomFilter) {
      throw error;
    }
    // Pre-process: auto-wrap in {% raw %} if partial Nunjucks tags detected
    basePrompt = autoWrapRawIfPartialNunjucks(basePrompt);
    // Note: Explicitly not using `renderVarsInObject` as it will re-call `renderString`; each call will
    // strip Nunjucks Tags, which breaks using raw (https://mozilla.github.io/nunjucks/templating.html#raw) e.g.
    // {% raw %}{{some_string}}{% endraw %} -> {{some_string}} -> ''
    return nunjucks.renderString(basePrompt, renderedVars);
  }
}

// ================================
// Extension Hooks
// ================================

/**
 * Context passed to beforeAll extension hooks.
 * Called once before the evaluation starts.
 */
export type BeforeAllExtensionHookContext = {
  /** The test suite configuration (mutable) */
  suite: TestSuite;
};

/**
 * Context passed to beforeEach extension hooks.
 * Called before each test case is evaluated.
 */
export type BeforeEachExtensionHookContext = {
  /** The test case about to be evaluated (mutable) */
  test: TestCase;
};

/**
 * Context passed to afterEach extension hooks.
 * Called after each test case is evaluated.
 *
 * When the hook returns the modified context, `result.namedScores`,
 * `result.metadata`, and `result.response.metadata` will be shallow-merged
 * into the evaluation result and persisted.
 */
export type AfterEachExtensionHookContext = {
  /** The test case that was evaluated */
  test: TestCase;
  /** The result of the evaluation (namedScores, metadata, and response.metadata are mutable) */
  result: EvaluateResult;
};

/**
 * Context passed to afterAll extension hooks.
 * Called once after all evaluations complete.
 *
 * @example
 * ```javascript
 * // extension.js
 * module.exports = {
 *   afterAll: async (context) => {
 *     console.log(`Eval ${context.evalId} completed`);
 *     console.log(`Results: ${context.results.length} tests`);
 *     // Send to monitoring, database, etc.
 *   }
 * };
 * ```
 */
export type AfterAllExtensionHookContext = {
  /** The test suite configuration */
  suite: TestSuite;
  /** All evaluation results as plain data objects */
  results: EvaluateResult[];
  /** Completed prompts with metrics */
  prompts: CompletedPrompt[];
  /** Unique identifier for this evaluation run */
  evalId: string;
  /** The full evaluation configuration */
  config: Partial<UnifiedConfig>;
};

/**
 * Maps hook names to their context types.
 * Used for type-safe extension hook invocation.
 */
export type ExtensionHookContextMap = {
  beforeAll: BeforeAllExtensionHookContext;
  beforeEach: BeforeEachExtensionHookContext;
  afterEach: AfterEachExtensionHookContext;
  afterAll: AfterAllExtensionHookContext;
};

/**
 * Runs extension hooks for the given hook name and context. The hook will be called with the context object,
 * and can update the context object to persist data into provider calls.
 * @param extensions - An array of extension paths, or null.
 * @param hookName - The name of the hook to run.
 * @param context - The context object to pass to the hook. T depends on the type of the hook.
 * @returns A Promise that resolves with one of the following:
 *  - The original context object, if no extensions are provided OR if the returned context is not valid.
 *  - The updated context object, if the extension hook returns a valid context object. The updated context,
 *    if defined, must conform to the type T; otherwise, a validation error is thrown.
 */
/**
 * Valid hook names that can be used to filter which hooks an extension runs for.
 * If an extension specifies one of these as its function name (e.g., file://path:beforeAll),
 * it will only run for that specific hook and use the NEW calling convention: (context, { hookName }).
 * If an extension specifies a custom function name (e.g., file://path:myHandler),
 * it will run for ALL hooks and use the LEGACY calling convention: (hookName, context).
 */
const EXTENSION_HOOK_NAMES = new Set(['beforeAll', 'beforeEach', 'afterEach', 'afterAll']);

/**
 * Extracts the hook name from an extension path.
 * Format: file://path/to/file.js:hookName or file://path/to/file.py:hook_name
 * @returns The hook name or undefined if not specified
 */
export function getExtensionHookName(extension: string): string | undefined {
  if (!extension.startsWith('file://')) {
    return undefined;
  }
  const lastColonIndex = extension.lastIndexOf(':');
  // Check if colon is part of Windows drive letter (position 8 after file://) or not present
  if (lastColonIndex > 8) {
    const functionName = extension.slice(lastColonIndex + 1);
    // Return undefined for empty strings (e.g., "file://hooks.js:")
    return functionName || undefined;
  }
  return undefined;
}

/**
 * Re-attaches the non-serializable `function` callable to prompts returned from a
 * `beforeAll` extension hook.
 *
 * Python extension hooks run in a subprocess, so the context is serialized with
 * `JSON.stringify` on the way in and parsed on the way out. (JavaScript hooks run
 * in-process and keep live references, so they are unaffected unless they clone the
 * suite themselves.) JSON cannot represent the `function` property that
 * `file://...:fn` prompts carry, so it is dropped on the round-trip. Without
 * restoring it, the evaluator falls back to sending the prompt's raw source as text
 * instead of executing the function
 * (https://github.com/promptfoo/promptfoo/issues/9653).
 *
 * A returned prompt is matched to an original by `label` (the stable identifier for
 * file-based prompts) and the function is only restored when the original carried one
 * and the `raw` source is unchanged — so a hook that intentionally rewrites a prompt
 * keeps its new behavior. Labels shared by more than one function-carrying original
 * are treated as ambiguous and skipped to avoid restoring the wrong function.
 */
function restorePromptFunctions(returnedPrompts: Prompt[], originalPrompts: Prompt[]): Prompt[] {
  if (!Array.isArray(returnedPrompts) || !Array.isArray(originalPrompts)) {
    return returnedPrompts;
  }

  const originalsByLabel = new Map<string, Prompt | null>();
  for (const original of originalPrompts) {
    if (!original || typeof original.function !== 'function' || original.label == null) {
      continue;
    }
    // A null entry marks an ambiguous (duplicated) label that must not be restored.
    originalsByLabel.set(original.label, originalsByLabel.has(original.label) ? null : original);
  }
  if (originalsByLabel.size === 0) {
    return returnedPrompts;
  }

  const restored = returnedPrompts.map((returned) => {
    if (!returned || typeof returned.function === 'function' || returned.label == null) {
      return returned;
    }
    const original = originalsByLabel.get(returned.label);
    if (original && original.raw === returned.raw) {
      return { ...returned, function: original.function };
    }
    return returned;
  });

  // A prompt function that was neither restored nor returned by the hook means the
  // prompt will render its raw source as text — the original #9653 symptom. Surface
  // why, so users get a breadcrumb instead of a silent behavior change.
  const returnedLabels = new Set<string>();
  for (const prompt of restored) {
    if (prompt?.label != null) {
      returnedLabels.add(prompt.label);
      if (typeof prompt.function === 'function') {
        originalsByLabel.delete(prompt.label);
      }
    }
  }
  for (const [label, original] of originalsByLabel) {
    if (original === null) {
      if (returnedLabels.has(label)) {
        logger.warn(
          `beforeAll extension hook: multiple prompts share the label "${label}", so their prompt functions cannot be safely restored after the hook's serialized round-trip. These prompts will render their raw source as text. Give each prompt a unique label to fix this.`,
        );
      }
    } else if (returnedLabels.has(label)) {
      logger.debug(
        `beforeAll extension hook rewrote prompt "${label}"; its original prompt function was not re-attached.`,
      );
    } else if (
      restored.some(
        (prompt) => prompt && typeof prompt.function !== 'function' && prompt.raw === original.raw,
      )
    ) {
      logger.warn(
        `beforeAll extension hook: prompt "${label}" carried a prompt function, but the hook returned its content under a different label. The function cannot be restored, so the prompt will render its raw source as text. Keep prompt labels unchanged to preserve prompt functions.`,
      );
    } else {
      logger.debug(
        `beforeAll extension hook removed prompt "${label}"; its prompt function no longer applies.`,
      );
    }
  }

  return restored;
}

type LiveValueMapper = (value: unknown) => unknown;

function mapGraderProviders(provider: unknown, map: LiveValueMapper): unknown {
  if (!isProviderTypeMap(provider)) {
    return map(provider);
  }
  const mapped: Record<string, unknown> = { ...provider };
  for (const key of GRADING_PROVIDER_TYPE_KEYS) {
    if (mapped[key] !== undefined) {
      mapped[key] = map(mapped[key]);
    }
  }
  return mapped;
}

function mapAssertionProviders(assertion: unknown, map: LiveValueMapper): unknown {
  if (!assertion || typeof assertion !== 'object') {
    return assertion;
  }
  const { type, assert, provider } = assertion as Record<string, unknown>;
  if (type === 'assert-set' && Array.isArray(assert)) {
    return { ...assertion, assert: assert.map((child) => mapAssertionProviders(child, map)) };
  }
  return provider === undefined
    ? assertion
    : { ...assertion, provider: mapGraderProviders(provider, map) };
}

/** Copies a test case, passing its providers, graders and scoring function through `map`. */
function mapTestLiveValues<T>(test: T, map: LiveValueMapper): T {
  if (!test || typeof test !== 'object' || Array.isArray(test)) {
    return test;
  }
  const { provider, options, assert, assertScoringFunction } = test as TestCase;
  return {
    ...test,
    ...(provider !== undefined && { provider: map(provider) }),
    ...(options?.provider !== undefined && {
      options: { ...options, provider: mapGraderProviders(options.provider, map) },
    }),
    ...(Array.isArray(assert) && {
      assert: assert.map((assertion) => mapAssertionProviders(assertion, map)),
    }),
    ...(assertScoringFunction !== undefined && {
      assertScoringFunction: map(assertScoringFunction),
    }),
  };
}

type BeforeHookContext = Partial<BeforeEachExtensionHookContext & BeforeAllExtensionHookContext>;

/**
 * Passes the live values a before-hook context carries through `map`: each test case's
 * providers, graders and scorer (in tests, defaultTest and scenarios) and nunjucks filters.
 */
function mapHookLiveValues<C>(hookName: string, context: C, map: LiveValueMapper): C {
  const { test, suite } = (context ?? {}) as BeforeHookContext;
  const mapTest = <T>(value: T) => mapTestLiveValues(value, map);
  const mapTests = <T>(values: T) => (Array.isArray(values) ? values.map(mapTest) : values);
  if (hookName === 'beforeEach' && test) {
    return { ...context, test: mapTest(test) };
  }
  if (hookName !== 'beforeAll' || !suite) {
    return context;
  }
  const { defaultTest, tests, scenarios, nunjucksFilters } = suite;
  return {
    ...context,
    suite: {
      ...suite,
      defaultTest: mapTest(defaultTest),
      tests: mapTests(tests),
      ...(Array.isArray(scenarios) && {
        scenarios: scenarios.map((scenario) =>
          scenario && typeof scenario === 'object'
            ? { ...scenario, config: mapTests(scenario.config), tests: mapTests(scenario.tests) }
            : scenario,
        ),
      }),
      ...(nunjucksFilters &&
        typeof nunjucksFilters === 'object' && {
          nunjucksFilters: Object.fromEntries(
            Object.entries(nunjucksFilters).map(([name, filter]) => [name, map(filter)]),
          ),
        }),
    },
  };
}

const LIVE_VALUE_REF = '__promptfoo_ref';

/**
 * Python hooks receive their context as JSON, which flattens live provider instances into
 * plain objects that can neither run nor be resolved, and drops functions such as a loaded
 * scorer or nunjucks filter. Send each one as a stand-in tagged with a reference (providers
 * keep their id and label) and put the live value back wherever its stand-in returns with the
 * same id, so hooks can still add, remove or reorder tests and assertions. A stand-in the hook
 * re-pointed loses its tag, so a later hook cannot match it to an unrelated value.
 */
function prepareSerializedHookContext<C>(hookName: string, context: C) {
  const live: { value: unknown; id?: string }[] = [];
  const toStandIn = (value: unknown) => {
    if (isApiProvider(value)) {
      const id = value.id();
      live.push({ value, id });
      return { id, label: value.label, [LIVE_VALUE_REF]: live.length - 1 };
    }
    if (typeof value === 'function') {
      live.push({ value });
      return { [LIVE_VALUE_REF]: live.length - 1 };
    }
    return value;
  };
  const fromStandIn = (value: unknown) => {
    if (!value || typeof value !== 'object' || !(LIVE_VALUE_REF in value)) {
      return value;
    }
    const { [LIVE_VALUE_REF]: ref, ...rest } = value as Record<string, unknown>;
    const entry = Number.isInteger(ref) ? live[ref as number] : undefined;
    if (entry && rest.id === entry.id) {
      return entry.value;
    }
    return Object.keys(rest).length > 0 ? rest : undefined;
  };
  return {
    input: mapHookLiveValues(hookName, context, toStandIn),
    restore: <R>(returned: R): R => mapHookLiveValues(hookName, returned, fromStandIn),
  };
}

export async function runExtensionHook<HookName extends keyof ExtensionHookContextMap>(
  extensions: string[] | null | undefined,
  hookName: HookName,
  context: ExtensionHookContextMap[HookName],
): Promise<ExtensionHookContextMap[HookName]> {
  if (!extensions || !Array.isArray(extensions) || extensions.length === 0) {
    return context;
  }

  telemetry.record('feature_used', {
    feature: 'extension_hook',
  });

  logger.debug(`Running ${hookName} hook with ${extensions.length} extension(s)`);

  let updatedContext: ExtensionHookContextMap[HookName] = { ...context };

  for (const extension of extensions) {
    invariant(typeof extension === 'string', 'extension must be a string');

    // Only run extensions that match the current hook name.
    // Extension format: file://path/to/file.js:functionName
    //
    // Behavior:
    // - If functionName is a known hook name (beforeAll, beforeEach, afterEach, afterAll),
    //   only run for that specific hook.
    // - If functionName is a custom name (e.g., myHandler, extension_hook),
    //   run for ALL hooks (generic handler pattern).
    // - If no functionName is specified, run for ALL hooks.
    const extensionHookName = getExtensionHookName(extension);
    if (
      extensionHookName &&
      EXTENSION_HOOK_NAMES.has(extensionHookName) &&
      extensionHookName !== hookName
    ) {
      logger.debug(
        `Skipping extension ${extension} for hook ${hookName} (extension targets ${extensionHookName} only)`,
      );
      continue;
    }

    // Determine calling convention based on function name:
    // - Known hook names (beforeAll, etc.) use NEW convention: (context, { hookName })
    //   These are hook-specific handlers that don't need hookName passed explicitly.
    // - Custom names or no function name use LEGACY convention: (hookName, context)
    //   These are generic handlers that need hookName to determine which hook is running.
    const useNewCallingConvention =
      extensionHookName && EXTENSION_HOOK_NAMES.has(extensionHookName);

    logger.debug(
      `Running extension ${extension} for hook ${hookName} (${useNewCallingConvention ? 'new' : 'legacy'} convention)`,
    );

    const extensionPath = extensionHookName
      ? extension.slice(0, -extensionHookName.length - 1)
      : extension;

    let extensionReturnValue;
    try {
      const { input, restore } = extensionPath.endsWith('.py')
        ? prepareSerializedHookContext(hookName, updatedContext)
        : { input: updatedContext, restore: <R>(returned: R): R => returned };
      if (useNewCallingConvention) {
        // NEW convention: fn(context, { hookName })
        // Use updatedContext so each extension sees changes from previous extensions
        extensionReturnValue = restore(await transform(extension, input, { hookName }, false));
      } else {
        // LEGACY convention: fn(hookName, context) - backwards compatible with pre-v0.102 hooks
        extensionReturnValue = restore(await transform(extension, hookName, input, false));
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const wrappedError = new Error(
        `Extension hook "${hookName}" failed for ${extension}: ${errorMessage}`,
      );
      (wrappedError as Error & { cause?: unknown }).cause = error;
      throw wrappedError;
    }

    // If the extension hook returns a value, update the context with the value's mutable fields.
    // This also provides backwards compatibility for extension hooks that do not return a value.
    if (extensionReturnValue) {
      switch (hookName) {
        case 'beforeAll': {
          (updatedContext as BeforeAllExtensionHookContext) = {
            suite: {
              ...(updatedContext as BeforeAllExtensionHookContext).suite,
              // Mutable properties:
              prompts: restorePromptFunctions(
                extensionReturnValue.suite.prompts,
                (updatedContext as BeforeAllExtensionHookContext).suite.prompts,
              ),
              providerPromptMap: extensionReturnValue.suite.providerPromptMap,
              tests: extensionReturnValue.suite.tests,
              scenarios: extensionReturnValue.suite.scenarios,
              defaultTest: extensionReturnValue.suite.defaultTest,
              nunjucksFilters: extensionReturnValue.suite.nunjucksFilters,
              derivedMetrics: extensionReturnValue.suite.derivedMetrics,
              redteam: extensionReturnValue.suite.redteam,
            },
          };
          break;
        }
        case 'beforeEach': {
          (updatedContext as BeforeEachExtensionHookContext) = {
            test: extensionReturnValue.test,
          };
          break;
        }
        case 'afterEach': {
          if (extensionReturnValue.result) {
            const currentResult = (updatedContext as AfterEachExtensionHookContext).result;
            const mergedResponse =
              currentResult.response && extensionReturnValue.result.response?.metadata
                ? {
                    ...currentResult.response,
                    metadata: {
                      ...currentResult.response.metadata,
                      ...extensionReturnValue.result.response.metadata,
                    },
                  }
                : currentResult.response;
            const validScores = filterFiniteScores(extensionReturnValue.result.namedScores || {});
            (updatedContext as AfterEachExtensionHookContext) = {
              test: (updatedContext as AfterEachExtensionHookContext).test,
              result: {
                ...currentResult,
                namedScores: {
                  ...currentResult.namedScores,
                  ...validScores,
                },
                metadata: {
                  ...currentResult.metadata,
                  ...(extensionReturnValue.result.metadata || {}),
                },
                response: mergedResponse,
              },
            };
          }
          break;
        }
        // No case for 'afterAll': it runs after results are persisted and is
        // intended for side effects (monitoring, cleanup). Return values are
        // intentionally ignored since there is no downstream consumer.
      }
    }
  }

  return updatedContext;
}
