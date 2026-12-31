import { AsyncLocalStorage } from 'node:async_hooks';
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
import { isRuntimeVar, renderVarsInObject, setLoadedFileMimeTypes } from './util/index';
import invariant from './util/invariant';
import { filterFiniteScores } from './util/numeric';
import { loadOptionalPackage } from './util/optionalPackage';
import { extractVariablesFromTemplate, getNunjucksEngine } from './util/templates';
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

/** Outcome of resolving one value, used to drive the fixed-point loop below. */
type Resolution = {
  value: VarValue;
  replaced: boolean;
  skippedReference: boolean;
  /**
   * Leaves this value settled, expressed relative to itself: `''` for the value
   * being a settled leaf, `"a"` or `"0","a"` for one below it. Each parent
   * re-bases the list as it bubbles up, so nothing has to scan the settled set.
   */
  settled: string[];
};

/** A value that is not a string leaf, so nothing below it is settled. */
type StringResolution = Omit<Resolution, 'settled'>;

/** Path to a nested leaf, one segment per container level. */
type LeafPath = readonly (string | number)[];

/**
 * Encodes a leaf path without ambiguity.
 *
 * Quoting every segment keeps `{ section: { text } }` and `{ 'section.text' }`
 * apart: joining with dots alone maps both to `section.text`, which would freeze
 * the wrong leaf.
 */
const leafPathKey = (segments: LeafPath): string =>
  segments.map((segment) => JSON.stringify(segment)).join(',');

const UNSETTLED: ReadonlySet<string> = new Set();

/**
 * Leaves that received a skipped payload, keyed by the container holding them
 * and stored relative to that container.
 *
 * `resolveVariables` is not one-shot: the iterative red team strategy renders
 * the same variables once per turn. A per-call set is enough to stop the payload
 * from being expanded within one render, but on the next one the payload text —
 * which can be a `file://` string — would be loaded as a file, so the standings
 * have to outlive the call.
 */
const settledLeaves = new WeakMap<object, Set<string>>();

function settledLeavesFor(value: VarValue): ReadonlySet<string> {
  return value !== null && typeof value === 'object'
    ? (settledLeaves.get(value) ?? UNSETTLED)
    : UNSETTLED;
}

/**
 * The settled leaves of one container, expressed relative to the root of the
 * walk that is visiting it.
 *
 * Standings are keyed to the container that holds them, so a value reused under
 * a new parent — `{ bundle: { data: previousData } }` — has to be re-based to
 * the path it now sits at. Without that, its settled leaves look like ordinary
 * text and the payload they hold is loaded as a file.
 */
function settledBelow(
  settled: ReadonlySet<string>,
  container: VarValue,
  relPath: LeafPath,
): ReadonlySet<string> {
  const own = settledLeavesFor(container);
  if (own.size === 0) {
    return settled;
  }
  const prefix = `${leafPathKey(relPath)},`;
  let combined: Set<string> | undefined;
  for (const relative of own) {
    const key = `${prefix}${relative}`;
    if (settled.has(key)) {
      continue;
    }
    combined ??= new Set(settled);
    combined.add(key);
  }
  return combined ?? settled;
}

/**
 * Resolves `{{ variableName }}` placeholders.
 *
 * Top-level string variables and placeholders nested inside object/array values
 * follow the same rules: only plain `{{ name }}` references are substituted, one
 * per pass, and a reference to a `skipResolveVars` entry marks the holder so the
 * final Nunjucks render leaves it alone. References to unknown variables stay
 * literal for Nunjucks to handle.
 */
export function resolveVariables(
  variables: Record<string, VarValue>,
  skipResolveVars?: string[],
  varsResolvedFromSkipped?: Set<string>,
): Record<string, VarValue> {
  let resolved: boolean;
  // Matches {{variableName}}, {{ variableName }}, etc. Global because one leaf
  // can hold several references: the pass limit below bounds reference chains,
  // not the number of placeholders a single string contains.
  const placeholder = /\{\{\s*(\w+)\s*\}\}/g;

  // Nested leaves that received the value of a skipped variable stop resolving,
  // so an injected payload is not rendered again. Tracking them by leaf instead
  // of freezing the whole container keeps sibling leaves resolving.
  const frozenLeaves = new Set<string>();

  // Standings recorded by an earlier render of the same containers: without
  // them the payload would be walked again on the next turn.
  for (const key of Object.keys(variables)) {
    const settled = settledLeavesFor(variables[key]);
    for (const relative of settled) {
      frozenLeaves.add(`${leafPathKey([key])},${relative}`);
    }
  }

  const isSkippedReference = (varName: string): boolean =>
    Boolean(skipResolveVars?.includes(varName) || varsResolvedFromSkipped?.has(varName));

  const resolveString = (value: string): StringResolution => {
    if (!value.includes('{{')) {
      return { value, replaced: false, skippedReference: false };
    }
    let replaced = false;
    let skippedReference = false;
    // Every eligible reference in the leaf resolves in one pass. Replacing a
    // single occurrence per pass capped an object-valued variable at five
    // substituted placeholders, because the loop's pass limit exists for
    // reference chains: `six: '{{name}} {{name}} …'` kept the sixth literal,
    // and unlike a top-level string an object leaf is not rendered by Nunjucks
    // afterwards.
    const next = value.replace(placeholder, (match: string, varName: string) => {
      if (variables[varName] === undefined) {
        // Do nothing - final nunjucks render will fail if necessary.
        // logger.warn(`Variable "${varName}" not found for substitution.`);
        return match;
      }
      if (containsRuntimeOpacity(variables[varName])) {
        // This is a register, a container that already carries a skipped
        // payload, or a plain wrapper holding one. Coercing any of them to a
        // string would copy model output, or the payload, out of its opacity,
        // so the reference is left for Nunjucks and the leaf counts as settled.
        skippedReference = true;
        return match;
      }
      const targetValue = variables[varName];
      if (
        typeof targetValue === 'string' &&
        new RegExp(`\\{\\{\\s*${varName}\\s*\\}\\}`).test(targetValue)
      ) {
        // A self-referential placeholder (`a: '{{ a }}'`) expands the text
        // quadratically every pass. Leave the literal in place so the cycle
        // cannot run the substitution loop out of stack space.
        return match;
      }
      replaced = true;
      skippedReference = skippedReference || isSkippedReference(varName);
      // `String.replace` with a replacer function keeps `$&`, `$'` and `` $` ``
      // in the substituted value literal.
      return variables[varName] as string;
    });
    return { value: replaced ? next : value, replaced, skippedReference };
  };

  /**
   * Containers already resolved in the current pass.
   *
   * Compact, programmatically built variables can share one subtree at many
   * positions — `[v, v]` wrapped twenty times holds 21 objects but a million
   * paths — and every position used to re-walk the whole subtree, which turns a
   * pass exponential in the nesting depth. One entry per container keeps it
   * linear. The map is rebuilt every pass because substitution changes what a
   * subtree resolves to.
   */
  let resolvedSubtrees = new Map<object, Resolution>();

  const resolveValue = (value: VarValue, path: LeafPath, active: WeakSet<object>): Resolution => {
    if (isRuntimeVarTagged(value)) {
      // Registers hold model output, so they are data. A placeholder inside one
      // is part of the text the model produced, not a reference to expand.
      return { value, replaced: false, skippedReference: false, settled: [] };
    }
    if (typeof value === 'string') {
      const leaf = leafPathKey(path);
      if (frozenLeaves.has(leaf)) {
        return { value, replaced: false, skippedReference: false, settled: [''] };
      }
      const result = resolveString(value);
      if (result.skippedReference) {
        // The leaf holds — or refuses — a skipped payload. Its own placeholders
        // are part of that payload, whatever they look like, so it is settled
        // for good.
        frozenLeaves.add(leaf);
      }
      // A settled leaf is reported as the empty relative path, which its parent
      // turns into the leaf's own key.
      return { ...result, settled: result.skippedReference ? [''] : [] };
    }
    if (!isPlainContainer(value)) {
      // Buffers, Dates and class instances are left untouched: only structures
      // built from JSON/YAML test cases are walked.
      return { value, replaced: false, skippedReference: false, settled: [] };
    }
    const container = value as object;
    // Variables can be built programmatically, so guard against self-referencing
    // objects instead of recursing forever. Entries are removed on the way out,
    // so a value shared by two siblings is resolved in both positions.
    if (active.has(container)) {
      return { value, replaced: false, skippedReference: false, settled: [] };
    }
    const cached = resolvedSubtrees.get(container);
    if (cached) {
      // A subtree shared by several positions resolves the same way in each, and
      // a hit means nothing descends into it again this pass. The cached
      // standings are kept on the container itself (`settledLeaves`), so the
      // reused subtree stays opaque through an alias without re-listing every
      // settled leaf under each alias path — which is what made the standings
      // exponential in the nesting depth.
      return { ...cached, settled: [] };
    }
    active.add(container);

    let replaced = false;
    let skippedReference = false;
    const settled: string[] = [];
    const collect = (child: VarValue, segment: string | number, parentPath: LeafPath): VarValue => {
      const result = resolveValue(child, [...parentPath, segment], active);
      replaced = replaced || result.replaced;
      skippedReference = skippedReference || result.skippedReference;
      if (result.settled.length > 0) {
        // Re-base the child's settled leaves on this container. Segments are
        // encoded the way `leafPathKey` encodes them, so the keys built here and
        // the keys built by a full walk are the same strings.
        const encoded = JSON.stringify(segment);
        for (const relative of result.settled) {
          settled.push(relative === '' ? encoded : `${encoded},${relative}`);
        }
      }
      // Standings stay container-local: a reused or reparented subtree carries
      // its own settled leaves in the WeakMap, and `settledBelow` re-bases them
      // during descent. Flattening every descendant's standings into the parent
      // would duplicate them exponentially through shared `[v, v]` wrappers.
      return result.value;
    };

    const rebuilt: VarValue = Array.isArray(value)
      ? (value as VarValue[]).map((child, index) => collect(child, index, path))
      : Object.fromEntries(
          Object.entries(value as Record<string, VarValue>).map(([key, child]) => [
            key,
            // Conversation history is runtime data and may contain untrusted
            // model output, so it is passed through unrendered (see
            // `renderVarsInObject`).
            key === '_conversation' ? child : collect(child, key, path),
          ]),
        );

    active.delete(container);

    // Only rebuild when something inside changed, so untouched values keep
    // their identity.
    const outcome: VarValue = replaced ? rebuilt : value;
    if (
      (replaced || skippedReference) &&
      settled.length > 0 &&
      typeof outcome === 'object' &&
      outcome
    ) {
      // A rebuild makes a new object, and the standings are keyed by identity:
      // they have to move to the copy even when this pass only substituted a
      // sibling placeholder, or the next render treats the settled payload as
      // plain text and loads it.
      settledLeaves.set(outcome, new Set(settled));
    }
    resolvedSubtrees.set(container, { value: outcome, replaced, skippedReference, settled });
    return { value: outcome, replaced, skippedReference, settled };
  };

  let iterations = 0;
  do {
    resolved = true;
    // Both halves of an entry — the substituted value and the leaves it settled
    // — depend on what the previous pass already froze, so each pass starts
    // empty rather than trusting results that may no longer hold.
    resolvedSubtrees = new Map();
    for (const key of Object.keys(variables)) {
      if (
        // Conversation history is runtime data. It keeps its placeholders, and
        // the relevance grader must see them unrendered (see renderVarsInObject
        // and test/smoke/advanced-features.test.ts).
        key === '_conversation' ||
        // Registers are tagged by `markRuntimeVar`: model output rather than a
        // variable to expand, and rebuilding would drop the tag.
        isRuntimeVarTagged(variables[key]) ||
        skipResolveVars?.includes(key) ||
        varsResolvedFromSkipped?.has(key)
      ) {
        continue;
      }
      const original = variables[key];
      const result = resolveValue(original, [key], new WeakSet());
      if (!result.replaced) {
        continue;
      }
      variables[key] = result.value;
      if (result.skippedReference && typeof original === 'string') {
        // Only a top-level string is settled this way; containers keep their own
        // per-leaf state and must stay walkable.
        varsResolvedFromSkipped?.add(key);
      }
      resolved = false; // Indicate that we've made a replacement and should check again
    }
    iterations++;
  } while (!resolved && iterations < 5);

  return variables;
}

// Utility: Detect partial/unclosed Nunjucks tags and wrap in {% raw %} if needed
function autoWrapRawIfPartialNunjucks(prompt: string): string {
  // Detects any occurrence of an opening Nunjucks tag without a matching close
  // e.g. "{%" or "{{" not followed by a closing "%}" or "}}"
  const hasPartialTag = /({%[^%]*$|{{[^}]*$|{#[^#]*$)/m.test(prompt);
  const alreadyWrapped = /{\%\s*raw\s*\%}/.test(prompt) && /{\%\s*endraw\s*\%}/.test(prompt);
  if (hasPartialTag && !alreadyWrapped) {
    return `{% raw %}${prompt}{% endraw %}`;
  }
  return prompt;
}

function referencesUndefinedVariables(template: string, vars: Record<string, VarValue>): boolean {
  return extractVariablesFromTemplate(template).some((variableName) => {
    const rootVariableName = /^([A-Za-z_]\w*)/.exec(variableName)?.[1];
    return Boolean(
      rootVariableName && rootVariableName !== 'env' && vars[rootVariableName] === undefined,
    );
  });
}

type SourceScope = {
  references: Map<string, Set<string>>;
  registers: ReadonlySet<string>;
};

const variableSources = new AsyncLocalStorage<SourceScope>();

// Only configured files and templates can authorize a read or substitution. Runtime data can be
// copied to a different key or serialized by a strategy or extension.
function* variableReferences(value: unknown): Generator<string> {
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const entry = pending.pop();
    if (typeof entry === 'string') {
      if (
        entry.startsWith('file://') ||
        entry.includes('{{') ||
        entry.includes('{%') ||
        entry.includes('{#')
      ) {
        yield entry;
      }
    } else if (entry && typeof entry === 'object' && !seen.has(entry)) {
      seen.add(entry);
      const proto = Object.getPrototypeOf(entry);
      if (
        !isRuntimeVarTagged(entry as VarValue) &&
        (Array.isArray(entry) || proto === null || proto === Object.prototype)
      ) {
        for (const child of Object.values(entry)) {
          pending.push(child);
        }
      }
    }
  }
}

type VariableCase = Pick<TestCase, 'vars' | 'metadata'>;

function externalVars(test: VariableCase): boolean {
  return Boolean(test.metadata?.__promptfoo?.remote || test.metadata?.__promptfoo?.replayedVars);
}

// A stored output cannot authorize a file read. A media URL already declared
// on this row under the same name can still be loaded from the configuration.
export function opaqueRegisterKeys(
  test: VariableCase,
  registers: Record<string, VarValue> = {},
): string[] {
  return Object.keys(registers).filter((key) => {
    const value = registers[key];
    return !(
      typeof value === 'string' &&
      value.startsWith('file://') &&
      Object.prototype.hasOwnProperty.call(test.vars ?? {}, key) &&
      test.vars?.[key] === value &&
      !externalVars(test) &&
      !isRuntimeSource(key, value) &&
      (isAudioFile(value) || isImageFile(value) || isVideoFile(value))
    );
  });
}

export function withVariableSources<T>(
  tests: VariableCase[],
  registerNames: string[],
  run: () => T,
): T {
  const registers = new Set(registerNames);
  const references = new Map<string, Set<string>>();
  for (const test of tests) {
    if (externalVars(test)) {
      continue;
    }
    const vars = test.vars;
    if (!vars || typeof vars !== 'object') {
      continue;
    }
    const runtime = new Set(runtimeVarKeys(vars as Record<string, VarValue>));
    for (const [key, value] of Object.entries(vars)) {
      if (registers.has(key) || runtime.has(key)) {
        continue;
      }
      for (const ref of variableReferences(value)) {
        const refs = references.get(key) ?? new Set<string>();
        refs.add(ref);
        references.set(key, refs);
      }
    }
  }
  return variableSources.run({ references, registers }, run);
}

export function withReplaySources<T>(suite: TestSuite, run: () => T): T {
  const tests: VariableCase[] = [...(suite.tests ?? [])];
  if (suite.defaultTest && typeof suite.defaultTest === 'object') {
    tests.push(suite.defaultTest);
  }
  for (const scenario of suite.scenarios ?? []) {
    for (const test of [...(scenario.config ?? []), ...(scenario.tests ?? [])]) {
      tests.push(test);
    }
  }
  // Scope restored cases before hooks and variable expansion. Ordinary
  // configuration transforms can still produce their own file inputs.
  const replay = tests.some(
    (test) => externalVars(test) || runtimeVarKeys(test.vars as Record<string, VarValue>).length,
  );
  return replay ? withVariableSources(tests, [], run) : run();
}

export function allowExpandedFiles(key: string, pattern: string, matches: string[]): void {
  const refs = variableSources.getStore()?.references.get(key);
  if (refs?.has(pattern)) {
    for (const match of matches) {
      refs.add(`file://${match}`);
    }
  }
}

function isRuntimeSource(key: string, value: VarValue): boolean {
  if (isRuntimeVar(key)) {
    return true;
  }
  const scope = variableSources.getStore();
  if (!scope) {
    return false;
  }
  if (scope.registers.has(key)) {
    return true;
  }
  for (const ref of variableReferences(value)) {
    if (!scope.references.get(key)?.has(ref)) {
      return true;
    }
  }
  return false;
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
  const runtime = new Set(runtimeVarKeys(vars));

  for (const [varName, value] of Object.entries(vars)) {
    if (
      !runtime.has(varName) &&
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
 * Resolves a single variable value from its source, mutating `vars` in place.
 *
 * A `file://` value is loaded from disk (`.js`/`.py` variables are executed, JSON
 * and YAML are parsed, media is base64-encoded); a `package:` value is loaded
 * through the package parser. Any other value is left untouched.
 */
async function loadVarValue(
  vars: Record<string, VarValue>,
  varName: string,
  value: VarValue,
  basePrompt: string,
  provider: ApiProvider | undefined,
  loadedMimeTypes: Map<string, string>,
  /**
   * Variables handed to `.js`/`.py` sources as their `otherVars`. Defaults to
   * the output holder, which is the whole variable map for a top-level var. A
   * nested source writes into a single-entry holder, so it needs the real map
   * passed separately to keep `otherVars.role` working.
   */
  scriptVars: Record<string, VarValue> = vars,
): Promise<void> {
  if (typeof value === 'string' && value.startsWith('file://')) {
    const basePath = cliState.basePath || '';
    const filePath = path.resolve(process.cwd(), basePath, value.slice('file://'.length));
    const fileExtension = filePath.split('.').pop();

    logger.debug(`Loading var ${varName} from file: ${filePath}`);
    if (isJavascriptFile(filePath)) {
      const javascriptOutput = (await (
        await importModule(filePath)
      )(varName, basePrompt, scriptVars, provider)) as {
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
        scriptVars,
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
      const fileType = isImageFile(filePath) ? 'image' : isVideoFile(filePath) ? 'video' : 'audio';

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

    const javascriptOutput = (await requiredModule(varName, basePrompt, scriptVars, provider)) as {
      output?: string;
      error?: string;
    };
    if (javascriptOutput.error) {
      throw new Error(`Error running ${value}: ${javascriptOutput.error}`);
    }
    if (typeof javascriptOutput.output !== 'string') {
      throw new Error(`Expected ${value} to return { output: string } but got ${javascriptOutput}`);
    }
    vars[varName] = javascriptOutput.output;
  }
}

/**
 * Marks a value that the model produced at runtime, such as a `storeOutputAs`
 * register carrying a structured response. These values are merged into the
 * next test's variables, but a `file://` string inside them is model output, not
 * a source to load: expanding it would let a reply read local files into the
 * following prompt.
 *
 * The marker is a `WeakSet` rather than a symbol property because responses can
 * arrive frozen — `transform: Object.freeze(JSON.parse(output))` is a normal way
 * to make a response immutable — and a frozen object accepts no property, which
 * would leave the value untagged and reopen the hole.
 */
const runtimeVars = new WeakSet<object>();

export function markRuntimeVar<T extends VarValue>(value: T): T {
  // Every container inside a register is model output too, so the tag covers the
  // subtree: a transform can pick one out (`selected: vars.saved.result`) and
  // hand it back as its own variable, and that child has to stay opaque on its
  // own rather than only through its parent.
  const pending: VarValue[] = [value];
  // The tag itself cannot decide what to skip. Conversation history is marked
  // again on every turn, and the entry appended since the last call is not
  // tagged yet — skipping tagged containers would leave it exposed to both
  // walkers. A call-local set keeps this walk bounded (cycles, shared children)
  // without hiding descendants that arrived later.
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object' || seen.has(current)) {
      continue;
    }
    seen.add(current);
    runtimeVars.add(current);
    if (!isPlainContainer(current)) {
      continue;
    }
    const children = Array.isArray(current)
      ? (current as VarValue[])
      : Object.values(current as Record<string, VarValue>);
    for (const child of children) {
      if (child !== null && typeof child === 'object') {
        pending.push(child);
      }
    }
  }
  return value;
}

/**
 * The keys of `vars` that hold a register right now.
 *
 * Read this *before* running a `transformVars`: a transform may replace a
 * register in place (`vars.saved = { ...vars.saved }`), and once it has, there is
 * no tagged object left to compare against.
 */
export function runtimeVarKeys(vars: Record<string, VarValue> | undefined): string[] {
  if (!vars) {
    return [];
  }
  return Object.keys(vars).filter(
    (key) => isRuntimeVarTagged(vars[key]) || isRuntimeSource(key, vars[key]),
  );
}

/**
 * Re-applies the register tag after a `transformVars` replaced the variable map.
 *
 * A `.py`/`.js` transform returns JSON, so the values it hands back are copies:
 * object identity — the only thing the tag can key on — is gone, and a
 * `file://` string inside a copied register was loaded as a source again. The
 * register's name is what makes its value model output, so provenance follows
 * the key across the copy, which is why the keys are taken beforehand
 * (`runtimeVarKeys`) rather than read off `from` here.
 */
export function carryRuntimeVars(keys: string[], to: Record<string, VarValue> | undefined): void {
  if (!to) {
    return;
  }
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(to, key)) {
      markRuntimeVar(to[key]);
    }
  }
}

/**
 * Copies settled-leaf standings onto a structurally identical copy of `from`.
 *
 * Standings are keyed on the container that holds them, so a value that went
 * through JSON — what every `.py`/`.js` transform returns — carries none of
 * them. Without the copy the next render treats a leaf that already holds a
 * skipped payload as ordinary text: with `payload: 'file://secret.txt'` and
 * `data: { attack: '{{ payload }}' }`, the first render settled `data.attack` on
 * the payload's text, and the render after the transform loaded that text as a
 * file. The two sides are walked in step because the copy has the same shape.
 */
export function copySettledLeaves(
  from: Record<string, VarValue> | VarValue,
  to: Record<string, VarValue> | VarValue | undefined,
): void {
  copySettledLeavesFrom(from, to, new WeakMap<object, WeakSet<object>>());
}

function copySettledLeavesFrom(
  from: Record<string, VarValue> | VarValue,
  to: Record<string, VarValue> | VarValue | undefined,
  visited: WeakMap<object, WeakSet<object>>,
): void {
  if (
    from === null ||
    to === null ||
    typeof from !== 'object' ||
    typeof to !== 'object' ||
    !isPlainContainer(from as VarValue) ||
    !isPlainContainer(to as VarValue)
  ) {
    return;
  }
  const source = from as object;
  const target = to as object;
  // Without a transform the two sides are the same objects, and walking a
  // `[v, v]` subtree would otherwise be repeated for every position — twice per
  // level, so a compact input costs exponential work.
  if (source === target) {
    return;
  }
  let targets = visited.get(source);
  if (!targets) {
    targets = new WeakSet<object>();
    visited.set(source, targets);
  } else if (targets.has(target)) {
    // A pair already walked; also stops a self-referencing copy.
    return;
  }
  targets.add(target);

  // A transform may intentionally recreate the container for the next turn.
  // Only carry the standing when the destination leaf still holds the original
  // value: a fresh template must stay resolvable instead of being frozen by an
  // older settled path.
  const unchanged = Array.isArray(from)
    ? from.every((item, index) => item === (to as VarValue[])[index])
    : Object.keys(from as Record<string, VarValue>).every(
        (key) =>
          Object.prototype.hasOwnProperty.call(to, key) &&
          (from as Record<string, VarValue>)[key] === (to as Record<string, VarValue>)[key],
      );
  if (unchanged) {
    const settled = settledLeaves.get(source);
    if (settled && settled.size > 0) {
      settledLeaves.set(target, new Set(settled));
    }
  }

  if (Array.isArray(from) || Array.isArray(to)) {
    if (!Array.isArray(from) || !Array.isArray(to)) {
      return;
    }
    const shared = Math.min(from.length, to.length);
    for (let index = 0; index < shared; index++) {
      copySettledLeavesFrom(from[index], to[index], visited);
    }
    return;
  }
  for (const key of Object.keys(from as Record<string, VarValue>)) {
    if (Object.prototype.hasOwnProperty.call(to, key)) {
      copySettledLeavesFrom(
        (from as Record<string, VarValue>)[key],
        (to as Record<string, VarValue>)[key],
        visited,
      );
    }
  }
}

/** Whether `value` carries the register tag that `markRuntimeVar` applies. */
export function isRuntimeVarTagged(value: VarValue): boolean {
  return value !== null && typeof value === 'object' && runtimeVars.has(value);
}

/**
 * Whether `value`, or any container nested inside it, carries runtime opacity:
 * a register tag or settled leaves. Coercing such a container to a string would
 * copy model output or a skipped payload out of its opacity — e.g. a tagged
 * array wrapped in a plain parent (`wrapper = [saved]`) stringifies to the
 * model-written placeholder, which a later pass expands. The reference is left
 * for Nunjucks instead of being coerced.
 */
function containsRuntimeOpacity(value: VarValue, seen: WeakSet<object> = new WeakSet()): boolean {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (isRuntimeVarTagged(value) || settledLeavesFor(value).size > 0) {
    return true;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (!isPlainContainer(value)) {
    return false;
  }
  const children = Array.isArray(value)
    ? (value as VarValue[])
    : Object.values(value as Record<string, VarValue>);
  return children.some((child) => containsRuntimeOpacity(child, seen));
}

/**
 * Whether a variable value is a plain object or an array, i.e. a container whose
 * nested entries should be walked. Buffers, dates and class instances are left
 * alone: only containers built from JSON/YAML test cases are rebuilt.
 */
function isPlainContainer(value: VarValue): boolean {
  if (Array.isArray(value)) {
    return true;
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** What a nested variable contains, as far as the async resolver cares. */
type NestedScan = {
  /** At least one `file://` string to load. */
  files: boolean;
  /** At least one `.js`/`.py` source, which reads its siblings as `otherVars`. */
  scripts: boolean;
};

/**
 * Whether a nested value holds a `file://` reference, and whether it holds a
 * nested script source.
 *
 * Walking this synchronously keeps the common case (no file references at all)
 * out of the async resolver below: that resolver allocates one promise per
 * visited node, which is fine for a handful of variables but adds up when a
 * suite renders structured vars thousands of times.
 */
function scanNestedReferences(
  value: VarValue,
  settled: ReadonlySet<string> = UNSETTLED,
  relPath: LeafPath = [],
  seen = new WeakSet<object>(),
): NestedScan {
  if (typeof value === 'string') {
    if (!value.startsWith('file://') || settled.has(leafPathKey(relPath))) {
      // A leaf settled by a skipped payload keeps its text verbatim, even when
      // that text happens to look like a file reference.
      return { files: false, scripts: false };
    }
    // `loadVarValue` executes these instead of reading them as text, so they
    // need the live variable map to be published while the walk is running.
    return { files: true, scripts: isJavascriptFile(value) || value.endsWith('.py') };
  }
  if (!isPlainContainer(value) || isRuntimeVarTagged(value)) {
    return { files: false, scripts: false };
  }
  // Variables can be built programmatically, so a self-referencing object must
  // not send this walk into infinite recursion.
  const container = value as object;
  if (seen.has(container)) {
    return { files: false, scripts: false };
  }
  seen.add(container);
  // A container reused under a new parent carries its own standings with it.
  const view = settledBelow(settled, value, relPath);
  const children: [string | number, VarValue][] = Array.isArray(value)
    ? (value as VarValue[]).reduce<[number, VarValue][]>((entries, item, index) => {
        // A sparse array has a hole where `item` is `undefined`; skipping the
        // hole keeps the child tuple from being destructured as `undefined`.
        if (item !== undefined) {
          entries.push([index, item]);
        }
        return entries;
      }, [])
    : Object.entries(value as Record<string, VarValue>)
        .filter(([key]) => key !== '_conversation')
        .map(([key, item]) => [key, item]);
  const found: NestedScan = { files: false, scripts: false };
  for (const [key, child] of children) {
    const result = scanNestedReferences(child, view, [...relPath, key], seen);
    found.files = found.files || result.files;
    found.scripts = found.scripts || result.scripts;
    if (found.files && found.scripts) {
      break;
    }
  }
  return found;
}

/**
 * Assigns an own data property, so a literal `__proto__` key from a JSON/YAML
 * variable stays a plain entry instead of invoking the legacy prototype setter.
 */
function setOwnEntry(target: Record<string, VarValue>, key: string, value: VarValue): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * A live view of the container being walked.
 *
 * A nested `.js` or `.py` source reads its siblings as `otherVars`, and a
 * top-level script sees all of them resolved, so the view starts as a copy of
 * the untouched container and is overwritten entry by entry as the walk reaches
 * each one. Starting empty would hide every sibling the walk has not visited
 * yet: in `{ derived: 'file://derive.js', role: 'sales' }`, the script would see
 * `otherVars.context.role` as undefined.
 */
type ContainerView = {
  /** Publishes a resolved entry so a script that runs later can read it. */
  set(key: string | number, value: VarValue): void;
  /** The publisher to hand to a child container (`undefined` for leaves). */
  child(key: string | number): ((partial: VarValue) => void) | undefined;
};

/** Used when no nested script can observe the container: allocates nothing. */
const NO_VIEW: ContainerView = { set: () => {}, child: () => undefined };

function createView(
  source: VarValue,
  publish: ((partial: VarValue) => void) | undefined,
): ContainerView {
  if (!publish) {
    return NO_VIEW;
  }
  // A shallow snapshot, not a rebuild: `Object.fromEntries` also keeps a literal
  // `__proto__` key an own entry.
  const partial: VarValue = Array.isArray(source)
    ? (source as VarValue[]).slice()
    : Object.fromEntries(Object.entries(source as Record<string, VarValue>));
  publish(partial);
  const set = (key: string | number, value: VarValue): void => {
    if (Array.isArray(partial)) {
      (partial as VarValue[])[key as number] = value;
    } else {
      setOwnEntry(partial as Record<string, VarValue>, key as string, value);
    }
  };
  return { set, child: (key) => (value) => set(key, value) };
}

/** Everything the nested walk needs that does not change as it descends. */
type NestedWalk = {
  basePrompt: string;
  provider: ApiProvider | undefined;
  loadedMimeTypes: Map<string, string>;
  /** The variable map a nested `.js`/`.py` source reads as `otherVars`. */
  scriptVars: Record<string, VarValue>;
  /** Leaves a skipped payload already owns, relative to the walked root. */
  settled: ReadonlySet<string>;
  /**
   * Subtrees already resolved in this render, or `undefined` when the variable
   * cannot use one.
   *
   * Variables can share one container at many positions — `[v, v]` built in code
   * holds 13 objects but 4096 paths — and `active` only bounds a cycle, since a
   * value referenced twice is walked twice. Without the memo each of those paths
   * reloads the same file.
   *
   * A `.js`/`.py` source is excluded: it runs with its own variable path and the
   * live `otherVars`, so a shared container has to execute once per position.
   */
  resolved: Map<object, VarValue> | undefined;
};

/**
 * Hands the settled-leaf standings of a container to its rebuilt copy.
 *
 * Rebuilding a container makes a new object, and a later render keys the
 * standings by identity: without this, a container that holds both a settled
 * payload leaf and a real file reference would forget the settled leaf as soon
 * as the reference was loaded.
 */
function carrySettledLeaves(source: VarValue, rebuilt: VarValue | undefined): VarValue {
  if (rebuilt === undefined) {
    return source;
  }
  const settled =
    source !== null && typeof source === 'object' ? settledLeaves.get(source) : undefined;
  if (settled) {
    settledLeaves.set(rebuilt as object, settled);
  }
  return rebuilt;
}

/**
 * Walks a nested object or array and resolves every `file://` string inside it
 * with the same rules as a top-level variable, so a structured variable renders
 * file content instead of the literal path (see #1613).
 *
 * Subtrees without a file reference are returned as-is rather than rebuilt, so
 * large structured variables (conversation history, dataset rows) cost a walk
 * but no allocation.
 */
async function resolveNestedReferences(
  value: VarValue,
  varPath: string,
  walk: NestedWalk,
  relPath: LeafPath,
  active: WeakSet<object> = new WeakSet(),
  publish?: (partial: VarValue) => void,
): Promise<VarValue> {
  if (walk.settled.has(leafPathKey(relPath))) {
    // A leaf that holds a skipped payload keeps its text verbatim, even when
    // that text looks like a file reference. Its parents still walk.
    return value;
  }
  if (Array.isArray(value)) {
    const array = value as VarValue[] & object;
    // The object branch guards registers; an array register has to be guarded
    // too. `scanNestedReferences()` already reports its contents as no source,
    // so without this the walk would read a model-controlled `file://` string
    // whenever a sibling in the same variable forced the variable to be walked.
    if (active.has(array) || isRuntimeVarTagged(value)) {
      // A self-referencing array must not be walked again.
      return value;
    }
    const cachedArray = walk.resolved?.get(array);
    if (cachedArray !== undefined) {
      return cachedArray;
    }
    active.add(array);
    let changed = false;
    const resolved: VarValue[] = [];
    const view = createView(value, publish);
    // A container reused under a new parent brings its own standings with it.
    const nested: NestedWalk = { ...walk, settled: settledBelow(walk.settled, value, relPath) };
    for (const [index, item] of array.entries()) {
      const next = await resolveNestedReferences(
        item,
        `${varPath}[${index}]`,
        nested,
        [...relPath, index],
        active,
        view.child(index),
      );
      changed = changed || next !== item;
      resolved.push(next);
      view.set(index, next);
    }
    // Entries of `active` are the containers currently being walked, not every
    // container seen: a value referenced twice is resolved both times.
    active.delete(array);
    const outcome = carrySettledLeaves(value, changed ? resolved : undefined);
    walk.resolved?.set(array, outcome);
    return outcome;
  }
  if (isPlainContainer(value)) {
    const container = value as Record<string, VarValue> & object;
    if (active.has(container) || isRuntimeVarTagged(value)) {
      return value;
    }
    const cachedContainer = walk.resolved?.get(container);
    if (cachedContainer !== undefined) {
      return cachedContainer;
    }
    active.add(container);
    let changed = false;
    // `Object.fromEntries` defines own data properties, so a literal
    // `__proto__` key in a JSON/YAML variable survives the rebuild.
    const entries: [string, VarValue][] = [];
    const view = createView(value, publish);
    // Same as the array branch: standings travel with the container.
    const nested: NestedWalk = { ...walk, settled: settledBelow(walk.settled, value, relPath) };
    for (const [key, item] of Object.entries(container)) {
      // Conversation history is runtime data and may contain untrusted model
      // output, so it is passed through untouched (see `renderVarsInObject`).
      if (key === '_conversation') {
        entries.push([key, item]);
        view.set(key, item);
        continue;
      }
      const next = await resolveNestedReferences(
        item,
        `${varPath}.${key}`,
        nested,
        [...relPath, key],
        active,
        view.child(key),
      );
      changed = changed || next !== item;
      entries.push([key, next]);
      view.set(key, next);
    }
    active.delete(container);
    const outcome = carrySettledLeaves(value, changed ? Object.fromEntries(entries) : undefined);
    walk.resolved?.set(container, outcome);
    return outcome;
  }
  if (typeof value === 'string' && value.startsWith('file://')) {
    // Reuse the top-level loader through a throwaway holder keyed by the nested
    // path, so debug logs name the nested field, while `.js`/`.py` sources read
    // `scriptVars` as their `otherVars`.
    const holder: Record<string, VarValue> = { [varPath]: value };
    await loadVarValue(
      holder,
      varPath,
      value,
      walk.basePrompt,
      walk.provider,
      walk.loadedMimeTypes,
      walk.scriptVars,
    );
    return holder[varPath];
  }
  return value;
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
  // Use the same protection for file loading, chained aliases and JSON rendering.
  const opaqueKeys = runtimeVarKeys(vars);
  if (opaqueKeys.length) {
    skipRenderVars = [...(skipRenderVars ?? []), ...opaqueKeys];
  }
  const loadedMimeTypes = setLoadedFileMimeTypes(vars);
  // Shared by every variable in this render, so a container reused across two
  // variables is loaded once.
  const resolvedSubtrees = new Map<object, VarValue>();

  let basePrompt = prompt.raw;
  // Check now, because a script variable or the prompt function can remove it from `vars`.
  const receivesConversation =
    prompt.function &&
    (Array.isArray(vars._conversation) ||
      (vars._conversation !== undefined && promptFunctionUsesConversation(prompt)));

  // Load files
  for (const [varName, value] of Object.entries(vars)) {
    if (
      // Conversation history and registers hold values the model produced, so
      // they are data rather than variable sources. `_conversation` is reserved;
      // registers are tagged by `markRuntimeVar`.
      varName === '_conversation' ||
      isRuntimeVarTagged(value) ||
      skipRenderVars?.includes(varName)
    ) {
      continue;
    }

    if (isPlainContainer(value)) {
      // Leaves settled by an earlier render of these same variables stay as they
      // are: their text is an injected payload, not a file to read.
      const settled = settledLeavesFor(value);
      // Only structured variables that actually reference a file need the async
      // walk; anything else is left exactly as the caller passed it.
      const nested = scanNestedReferences(value, settled);
      if (nested.files) {
        // A nested script reads its siblings as `otherVars`, so it must see the
        // resolved values rather than the untouched container: the walk
        // publishes a live view under this variable's name.
        const scriptVars = nested.scripts ? { ...vars } : vars;
        vars[varName] = await resolveNestedReferences(
          value,
          varName,
          {
            basePrompt,
            provider,
            loadedMimeTypes,
            scriptVars,
            settled,
            // A script's output depends on where it sits, so a variable that
            // carries one is walked per position instead of memoized.
            resolved: nested.scripts ? undefined : resolvedSubtrees,
          },
          [],
          undefined,
          nested.scripts
            ? (partial) => {
                scriptVars[varName] = partial;
              }
            : undefined,
        );
        // The nested loader runs against a throwaway holder, and MIME
        // provenance is published onto whichever variable map it was given, so
        // surface the merged map on the caller's variables: an alias to the
        // loaded bytes (`audio: '{{ clips }}'`) is only typed correctly if
        // `getLoadedFileMimeType(vars, audio)` can find it.
        setLoadedFileMimeTypes(vars, loadedMimeTypes);
      }
      continue;
    }

    await loadVarValue(vars, varName, value, basePrompt, provider, loadedMimeTypes);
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
  // Third party integrations
  if (prompt.raw.startsWith('portkey://')) {
    const portKeyResult = await getPortkeyPrompt(prompt.raw.slice('portkey://'.length), vars);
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
      vars,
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
      vars,
      majorVersion === undefined ? undefined : Number(majorVersion),
      minorVersion === undefined ? undefined : Number(minorVersion),
    );
    return heliconeResult;
  }
  // Vars values can be template strings, so pre-render them first. The JSON
  // branch only substitutes `{{ alias }}` once and Nunjucks does not re-render
  // the substituted value, so an alias whose value is itself `{{ saved }}` would
  // otherwise be sent as the literal `{{ saved }}` instead of the stored reply.
  const renderedVars = Object.fromEntries(
    Object.entries(vars).map(([key, value]) => {
      if (
        typeof value !== 'string' ||
        skipRenderVars?.includes(key) ||
        varsResolvedFromSkipped.has(key)
      ) {
        return [key, value];
      }

      if (referencesUndefinedVariables(value, vars)) {
        return [key, value];
      }

      return [key, nunjucks.renderString(autoWrapRawIfPartialNunjucks(value), vars)];
    }),
  );

  // Render prompt
  try {
    if (getEnvBool('PROMPTFOO_DISABLE_JSON_AUTOESCAPE')) {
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
