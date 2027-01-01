import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import fs from 'fs/promises';
import * as path from 'path';

import cliState from './cliState';
import { getLiteralVarNames } from './contracts/literalVars';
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

// Store only a container's own literal strings. Reused subtrees keep their
// protection without copying paths to every ancestor, and edits invalidate a
// single entry without losing its siblings.
const settledLeaves = new WeakMap<object, Map<string, string>>();

function isSettled(owner: object, key: string, value: VarValue): boolean {
  return typeof value === 'string' && settledLeaves.get(owner)?.get(key) === value;
}

function settle(owner: object, key: string, value: string): void {
  let leaves = settledLeaves.get(owner);
  if (!leaves) {
    leaves = new Map();
    settledLeaves.set(owner, leaves);
  }
  leaves.set(key, value);
}

function copyOwnLeaves(leaves: ReadonlyMap<string, string> | undefined, to: object): void {
  if (leaves) {
    for (const [key, value] of leaves) {
      if (
        Object.prototype.hasOwnProperty.call(to, key) &&
        (to as Record<string, VarValue>)[key] === value
      ) {
        settle(to, key, value);
      }
    }
  }
}

export function copySettledLeaves(from: VarValue, to: VarValue | undefined): void {
  if (from !== to && isPlainContainer(from)) {
    snapshotDescendants(from)(to);
  }
}

export function resolveVariables(
  variables: Record<string, VarValue>,
  skipResolveVars?: string[],
  varsResolvedFromSkipped?: Set<string>,
  renderContainers = false,
): Record<string, VarValue> {
  const skipped = new Set([
    '_conversation',
    ...(skipResolveVars ?? []),
    ...(varsResolvedFromSkipped ?? []),
  ]);
  const original = { ...variables };
  const resolved = new Map<object, object>();
  const opaqueContainers = new WeakSet<object>();
  const placeholder = /\{\{\s*(\w+)\s*\}\}/g;

  for (const [key, value] of Object.entries(original)) {
    if (isSettled(variables, key, value)) {
      skipped.add(key);
      varsResolvedFromSkipped?.add(key);
    }
  }

  // Collapse simple alias chains iteratively so they don't consume the
  // recursion budget for templates that can branch. Stop at opaque inputs.
  const aliases = new Map<string, string>();
  function aliasTarget(start: string): string {
    let key = start;
    const seen = new Set<string>();
    while (!skipped.has(key) && !seen.has(key)) {
      const cached = aliases.get(key);
      if (cached) {
        key = cached;
        break;
      }
      const value = original[key];
      const next = typeof value === 'string' && /^\{\{\s*(\w+)\s*\}\}$/.exec(value)?.[1];
      if (
        !next ||
        !Object.prototype.hasOwnProperty.call(original, next) ||
        typeof original[next] !== 'string'
      ) {
        break;
      }
      seen.add(key);
      key = next;
    }
    // Leave cyclic references to the normal stack guard. Cache their
    // identities too, so a large cycle isn't walked again for every node.
    const cyclic = seen.has(key);
    for (const name of seen) {
      aliases.set(name, cyclic ? name : key);
    }
    return cyclic ? start : key;
  }

  // Follow references in the authored string, never the text inserted from a
  // skipped variable. This also resolves ordinary chains beside a literal
  // payload independently of property order.
  function expand(text: string, stack: Set<string>): { text: string; literal: boolean } {
    let literal = false;
    const result = text.replace(placeholder, (match: string, name: string) => {
      if (!Object.prototype.hasOwnProperty.call(original, name) || stack.size > 5) {
        return match;
      }
      const key = aliasTarget(name);
      if (stack.has(key)) {
        return match;
      }
      const target = original[key];
      if (target === undefined) {
        return match;
      }
      if (typeof target === 'object' && target !== null) {
        // Keep structured aliases intact for callers inspecting variable maps.
        // Convert them only at the prompt boundary and keep runtime data
        // out of the final template pass.
        if (!renderContainers) {
          return match;
        }
        const opaque = skipped.has(key) || isRuntimeVarTagged(target);
        const rendered = opaque ? target : visit(target);
        // Even brace-free data from a nested array can complete a tag.
        literal ||= opaque || opaqueContainers.has(rendered);
        return String(rendered);
      }
      if (skipped.has(key)) {
        literal = true;
        return String(target);
      }
      if (typeof target !== 'string' || !target.includes('{{')) {
        return String(target);
      }
      stack.add(key);
      const nested = expand(target, stack);
      stack.delete(key);
      literal ||= nested.literal;
      return nested.text;
    });
    return { text: result, literal };
  }

  function visit(value: object): object {
    if (!isPlainContainer(value) || isRuntimeVarTagged(value)) {
      opaqueContainers.add(value);
      return value;
    }
    const cached = resolved.get(value);
    if (cached) {
      return cached;
    }
    resolved.set(value, value);
    let copy: Record<string, VarValue> | undefined;
    for (const [key, child] of Object.entries(value)) {
      if (key === '_conversation' || isSettled(value, key, child)) {
        opaqueContainers.add(value);
        continue;
      }
      let next = child;
      let literal = false;
      if (typeof child === 'string' && child.includes('{{')) {
        const replacement = expand(child, new Set());
        next = replacement.text;
        literal = replacement.literal;
      } else if (child && typeof child === 'object') {
        next = visit(child);
      }
      if (literal || (next && typeof next === 'object' && opaqueContainers.has(next))) {
        opaqueContainers.add(value);
      }
      if (next !== child || literal) {
        if (!copy) {
          copy = (Array.isArray(value) ? value.slice() : { ...value }) as Record<string, VarValue>;
          copyOwnLeaves(settledLeaves.get(value), copy);
        }
        copy[key] = next;
        if (literal) {
          settle(copy, key, next);
        }
      }
    }
    if (copy) {
      resolved.set(value, copy);
      if (opaqueContainers.has(value)) {
        opaqueContainers.add(copy);
      }
    }
    return copy ?? value;
  }

  for (const [key, value] of Object.entries(original)) {
    if (skipped.has(key)) {
      continue;
    }
    if (typeof value === 'string' && value.includes('{{')) {
      const result = expand(value, new Set([key]));
      variables[key] = result.text;
      if (result.literal) {
        varsResolvedFromSkipped?.add(key);
        settle(variables, key, result.text);
      }
    } else if (value && typeof value === 'object') {
      variables[key] = visit(value);
    }
  }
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
  unusedInputs: boolean;
  hasNestedInput: boolean;
  remoteColumns?: Map<string, string>;
};

const variableSources = new AsyncLocalStorage<SourceScope>();

function isReference(value: string): boolean {
  return value.startsWith('file://') || value.startsWith('package:') || /\{[{%#]/.test(value);
}

// A generated row can be unwrapped, copied or serialized by a hook. As
// with imported data, keep the enclosing variable literal in that case.
// A conversation next to a configured file excludes only its own branch.
function scanVariable(value: VarValue) {
  let hasNestedInput = false;
  const references = new Set<string>();
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const entry = pending.pop();
    if (typeof entry === 'string' && isReference(entry)) {
      references.add(entry);
    } else if (isPlainContainer(entry) && !seen.has(entry)) {
      seen.add(entry);
      if (isRuntimeVarTagged(entry)) {
        hasNestedInput = true;
        continue;
      }
      if (
        ('inputVars' in entry && getLiteralVarNames(entry, 'inputVars')?.length) ||
        ('vars' in entry &&
          (getLiteralVarNames(entry)?.length || isExternalRow(entry as VariableCase)))
      ) {
        return undefined;
      }
      for (const [key, child] of Object.entries(entry)) {
        if (key === '_conversation' || isSettled(entry, key, child)) {
          // Another variable can refer to a message or one of its children.
          markRuntimeVar(child);
          hasNestedInput = true;
        } else {
          pending.push(child);
        }
      }
    }
  }
  return { references, hasNestedInput };
}

type VariableCase = Pick<TestCase, 'vars' | 'metadata'>;

// Simple session IDs and labels need not freeze a configured prompt. Keep
// structured runtime data opaque even if a transform must assemble its parts.
function opaqueRuntimeKeys(vars: Record<string, VarValue>): string[] {
  return runtimeVarKeys(vars).filter((key) => {
    const value = vars[key];
    return (
      !isRuntimeVar(key) ||
      (value !== null && typeof value === 'object') ||
      (typeof value === 'string' && isReference(value))
    );
  });
}

function isExternalRow(test: VariableCase): boolean {
  const origin = test.metadata?.__promptfoo;
  return Boolean(origin?.remote || origin?.replayedVars);
}

// Classify external inputs before local defaults are merged into the row.
export function preserveLiteralVars(
  test: VariableCase,
  external = isExternalRow(test),
  previous?: {
    vars: NonNullable<TestCase['vars']>;
    registers: ReadonlySet<string>;
    imports: ReadonlySet<string>;
  },
): void {
  const origin = test.metadata?.__promptfoo;
  const vars = (test.vars ?? {}) as Record<string, VarValue>;
  // Restored scalars can encode structured data for a later transform.
  const keys = new Set(external ? Object.keys(vars) : runtimeVarKeys(vars));
  const imports = new Set<string>(
    !external && Array.isArray(origin?.importedVars) ? origin.importedVars : [],
  );
  if (previous && !external) {
    for (const [key, value] of Object.entries(vars)) {
      if (previous.registers.has(key)) {
        keys.add(key);
      }
      if (previous.imports.has(key) && isDeepStrictEqual(previous.vars[key], value)) {
        imports.add(key);
      } else if (!keys.has(key) && !isDeepStrictEqual(previous.vars[key], value)) {
        keys.add(key);
        // Data added by a local hook follows the same rules as a vars
        // import. Preserve matrix choices and allow a prompt to ignore it.
        if (!isExternalRow(test)) {
          imports.add(key);
        }
      }
    }
  }
  if (keys.size || imports.size || (external && origin?.importedVars)) {
    test.metadata = {
      ...test.metadata,
      __promptfoo: {
        ...origin,
        literalVars: [...new Set([...(getLiteralVarNames(test) ?? []), ...keys])],
        ...((imports.size || origin?.importedVars) && { importedVars: [...imports] }),
      },
    };
  }
}

// Nested evaluations own their configuration. Only re-renders of a row inherit its policy.
export function withFreshVariableSources<T>(run: () => T): T {
  return variableSources.exit(run);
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
      !getLiteralVarNames(test)?.includes(key) &&
      !isRuntimeSource(key, value) &&
      (isAudioFile(value) || isImageFile(value) || isVideoFile(value))
    );
  });
}

function sourceScope(test: VariableCase, registerNames: string[] = []): SourceScope {
  const registers = new Set([...registerNames, ...(getLiteralVarNames(test) ?? [])]);
  const references = new Map<string, Set<string>>();
  let hasNestedInput = false;
  for (const [key, value] of Object.entries(test.vars ?? {})) {
    if (registers.has(key) || isRuntimeVar(key) || isRuntimeVarTagged(value)) {
      continue;
    }
    const scan = scanVariable(value);
    if (!scan) {
      registers.add(key);
      continue;
    }
    hasNestedInput ||= scan.hasNestedInput;
    if (scan.references.size) {
      references.set(key, scan.references);
    }
  }
  const origin = test.metadata?.__promptfoo;
  const imports = origin?.importedVars;
  const unusedInputs =
    registers.size > 0 &&
    !registerNames.length &&
    !origin?.remote &&
    !origin?.replayedVars &&
    [...registers].every((key) => {
      if (Array.isArray(imports) && imports.includes(key)) {
        return true;
      }
      const value = test.vars?.[key];
      if (typeof value !== 'object') {
        return isRuntimeVar(key) && (typeof value !== 'string' || !isReference(value));
      }
      if (!isPlainContainer(value) || isRuntimeVarTagged(value)) {
        return false;
      }
      const scan = scanVariable(value);
      return !scan || (isRuntimeVar(key) && scan.references.size === 0);
    });
  // Only the remote row's own string columns can be projected into a
  // function's prompt. Local defaults and model registers stay out of it.
  let remoteColumns: Map<string, string> | undefined;
  if (origin?.remote === true && !origin.replayedVars && !registerNames.length && !hasNestedInput) {
    remoteColumns = new Map();
    for (const key of registers) {
      const value = test.vars?.[key];
      if (
        typeof value === 'string' &&
        !isRuntimeVar(key) &&
        !(Array.isArray(imports) && imports.includes(key))
      ) {
        remoteColumns.set(key, value);
      }
    }
  }
  return { references, registers, unusedInputs, hasNestedInput, remoteColumns };
}

// A script or prompt function may use a configured template or dynamic config
// alongside unused inputs. Once the function reads opaque data, treat its output as
// final. Use ordinary properties so structuredClone and JSON copies still work.
function watchInputVars(
  vars: object,
  scope: Pick<SourceScope, 'unusedInputs'>,
  keys: Iterable<string>,
) {
  const restore: Array<() => void> = [];
  for (const key of keys) {
    const original = Object.getOwnPropertyDescriptor(vars, key);
    if (!original) {
      // A transform can delete a variable without removing its literal marker.
      continue;
    }
    if (!original.configurable || !original.writable) {
      scope.unusedInputs = false;
      continue;
    }
    const get = () => {
      scope.unusedInputs = false;
      return original.value;
    };
    Object.defineProperty(vars, key, {
      get,
      set(value) {
        Object.defineProperty(vars, key, { ...original, value });
      },
    });
    restore.push(() => {
      if (Object.getOwnPropertyDescriptor(vars, key)?.get === get) {
        Object.defineProperty(vars, key, original);
      }
    });
  }
  return () => restore.forEach((reset) => reset());
}

export function withVariableSources<T>(
  test: VariableCase,
  registerNames: string[],
  run: () => T,
): T {
  return variableSources.run(sourceScope(test, registerNames), run);
}

function suiteCases(suite: TestSuite): VariableCase[] {
  const cases: VariableCase[] = [...(suite.tests ?? [])];
  if (suite.defaultTest && typeof suite.defaultTest === 'object') {
    cases.push(suite.defaultTest);
  }
  for (const scenario of suite.scenarios ?? []) {
    cases.push(...scenario.config, ...(scenario.tests ?? []));
  }
  return cases;
}

function hookCases(context: BeforeHookContext): VariableCase[] {
  return context.suite ? suiteCases(context.suite) : context.test ? [context.test] : [];
}

// Keep a detached graph with shared references and Buffer values intact.
// structuredClone converts a Node Buffer to a plain Uint8Array.
function cloneVars<T extends object>(vars: T): T {
  return deserialize(serialize(vars));
}

// A transform can extract data from a nested conversation even when no
// top-level variable is literal. Retain tags on unchanged descendants too.
export function protectedTransformInput(test: VariableCase) {
  const { vars } = test;
  if (!vars) {
    return;
  }
  const { registers, hasNestedInput } = sourceScope(test);
  if (registers.size || hasNestedInput || test.metadata?.__promptfoo?.importedVars?.length) {
    const copy = cloneVars(vars);
    snapshotDescendants(vars)(copy);
    return copy;
  }
}

// Each extension sees the preceding extension's result. A JS spread or a
// Python round trip may replace or reorder the rows, so never match by position.
function captureHookSources(input: BeforeHookContext) {
  const rows = hookCases(input);
  const hadExternalTest = input.test && isExternalRow(input.test);
  // Even a fully local suite can receive data from a hook. Keep the
  // originals before detaching the hook's maps. A later transform may
  // turn plain JSON or fragments into a file or template reference.
  const original = rows.map((row) => {
    const vars = row.vars ?? {};
    const imports = row.metadata?.__promptfoo?.importedVars;
    return {
      vars,
      registers: sourceScope(row).registers,
      imports: new Set<string>(Array.isArray(imports) ? imports : []),
      // The scan can tag earlier aliases of a later conversation. Save
      // those tags before cloning drops object identity.
      restore: snapshotDescendants(vars),
    };
  });
  const marker = input.suite ? `__promptfoo_source_${crypto.randomUUID()}` : undefined;
  for (const [index, row] of rows.entries()) {
    if (marker) {
      Reflect.set(row, marker, index);
    }
    if (row.vars) {
      row.vars = cloneVars(row.vars);
    }
  }
  return (result: BeforeHookContext) => {
    for (const row of new Set(hookCases(result))) {
      const index = marker ? Reflect.get(row, marker) : 0;
      if (marker) {
        Reflect.deleteProperty(row, marker);
      }
      // An existing external beforeEach row already includes trusted defaults.
      // New external rows need classification even if the input was all local.
      const previous = Number.isInteger(index) ? original[index] : undefined;
      const external = !previous || (!hadExternalTest && isExternalRow(row));
      previous?.restore(row.vars);
      preserveLiteralVars(row, external, previous);
    }
  };
}

export function prepareVariableSources(suite: TestSuite): void {
  for (const test of suiteCases(suite)) {
    preserveLiteralVars(test);
  }
}

function rememberTemplate(key: string, value: VarValue): void {
  if (
    typeof value === 'string' &&
    value.includes('{') &&
    !value.startsWith('file://') &&
    !value.startsWith('package:')
  ) {
    const references = variableSources.getStore()?.references;
    if (references) {
      const templates = references.get(key) ?? new Set<string>();
      templates.add(value);
      references.set(key, templates);
    }
  }
}

// Configured scripts and prompt functions can both write to the live vars
// map. Only new templates are eligible, never new files or packages.
function trackTemplateWrites(vars: Record<string, VarValue>, hasOpaqueInputs: boolean) {
  const scope = variableSources.getStore();
  if (!scope || (hasOpaqueInputs && !scope.unusedInputs)) {
    return;
  }
  const before = new Map<string, Set<string>>();
  const watched = new Set(scope.registers);
  for (const [key, value] of Object.entries(vars)) {
    const scan = scanVariable(value);
    if (scan?.references.size) {
      before.set(key, scan.references);
    }
    // An unmarked variable can share an entire imported object or one of
    // its descendants. Reading either name consumes the same opaque data.
    if (!scan || scan.hasNestedInput) {
      watched.add(key);
    }
  }
  const restore = scope.unusedInputs ? watchInputVars(vars, scope, watched) : undefined;
  return () => {
    restore?.();
    if (hasOpaqueInputs && !scope.unusedInputs) {
      return;
    }
    for (const [key, value] of Object.entries(vars)) {
      const scan = scanVariable(value);
      if (scan && !scan.hasNestedInput) {
        for (const ref of scan.references) {
          if (!before.get(key)?.has(ref)) {
            rememberTemplate(key, ref);
          }
        }
      }
    }
  };
}

function isRuntimeSource(key: string, value: VarValue): boolean {
  const scope = variableSources.getStore();
  if (isRuntimeVar(key) || scope?.registers.has(key)) {
    return true;
  }
  if (!isPlainContainer(value)) {
    return (
      !!scope &&
      typeof value === 'string' &&
      isReference(value) &&
      !scope.references.get(key)?.has(value)
    );
  }
  const refs = scanVariable(value)?.references;
  if (!refs) {
    return true;
  }
  if (scope) {
    const allowed = scope.references.get(key);
    for (const ref of refs) {
      if (!allowed?.has(ref)) {
        return true;
      }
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

async function loadVarValue(
  vars: Record<string, VarValue>,
  varName: string,
  value: string,
  basePrompt: string,
  provider: ApiProvider | undefined,
  loadedMimeTypes: Map<string, string>,
): Promise<string> {
  if (value.startsWith('file://')) {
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
      return javascriptOutput.output;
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
      return pythonScriptOutput.output.trim();
    } else if (fileExtension === 'yaml' || fileExtension === 'yml') {
      return JSON.stringify(loadYaml(await fs.readFile(filePath, 'utf8')) as string | object);
    } else if (fileExtension === 'pdf' && !getEnvBool('PROMPTFOO_DISABLE_PDF_AS_TEXT')) {
      telemetry.record('feature_used', {
        feature: 'extract_text_from_pdf',
      });
      return extractTextFromPDF(filePath);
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

          return `data:${mimeType};base64,${base64Data}`;
        } else {
          // Keep existing behavior for video/audio files (raw base64)
          if (
            fileType === 'audio' &&
            fileExtension?.toLowerCase() === 'm4a' &&
            provider?.getAudioInputFormat?.() === 'google'
          ) {
            loadedMimeTypes.set(base64Data, 'audio/mp4');
          }
          return base64Data;
        }
      } catch (error) {
        throw new Error(
          `Failed to load ${fileType} ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      return (await fs.readFile(filePath, 'utf8')).trim();
    }
  } else {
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
      throw new Error(`Expected ${value} to return { output: string } but got ${javascriptOutput}`);
    }
    return javascriptOutput.output;
  }
}

// Weak identity tags also work on frozen model responses. A local visited set
// lets a later turn tag newly appended conversation entries or replaced children.
const runtimeVars = new WeakSet<object>();

export function markRuntimeVar<T extends VarValue>(value: T): T {
  const seen = new WeakSet<object>();
  const pending: VarValue[] = [value];
  while (pending.length) {
    const entry = pending.pop();
    if (!entry || typeof entry !== 'object' || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    runtimeVars.add(entry);
    if (isPlainContainer(entry)) {
      for (const child of Object.values(entry)) {
        if (child && typeof child === 'object') {
          pending.push(child);
        }
      }
    }
  }
  return value;
}

export function runtimeVarKeys(vars: Record<string, VarValue> | undefined): string[] {
  if (!vars) {
    return [];
  }
  return Object.keys(vars).filter(
    (key) => isRuntimeVarTagged(vars[key]) || isRuntimeSource(key, vars[key]),
  );
}

// Snapshot register names before a transform can replace or clone the original values.
export function carryRuntimeVars(
  keys: string[],
  to: Record<string, VarValue> | undefined,
  from?: Record<string, VarValue>,
): void {
  if (!to) {
    return;
  }
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(to, key)) {
      markRuntimeVar(to[key]);
    }
  }
  if (from && variableSources.getStore()?.hasNestedInput) {
    snapshotDescendants(from)(to);
  }
}

// Save only the container graph and its protection flags. An in-place edit
// can disconnect a descendant even when its top-level parent never changes.
function snapshotDescendants(root: object) {
  type Snapshot = {
    runtime: boolean;
    children: Map<string, Snapshot>;
    source: Record<string, VarValue>;
    leaves?: Map<string, string>;
  };
  const captured = new WeakMap<object, Snapshot>();
  function capture(value: object): Snapshot {
    const existing = captured.get(value);
    if (existing) {
      return existing;
    }
    const node: Snapshot = {
      runtime: isRuntimeVarTagged(value),
      children: new Map(),
      source: value as Record<string, VarValue>,
    };
    captured.set(value, node);
    if (!node.runtime) {
      const leaves = settledLeaves.get(value);
      if (leaves) {
        node.leaves = new Map(leaves);
      }
      for (const [key, child] of Object.entries(value)) {
        if (isPlainContainer(child)) {
          node.children.set(key, capture(child));
        }
      }
    }
    return node;
  }

  const snapshot = capture(root);
  // Iterative providers reuse the snapshot. Only skip cycles within this pass.
  function restore(
    node: Snapshot,
    target: VarValue | undefined,
    seen = new WeakMap<Snapshot, WeakSet<object>>(),
  ): void {
    if (!isPlainContainer(target)) {
      return;
    }
    const copies = seen.get(node) ?? new WeakSet<object>();
    if (copies.has(target)) {
      return;
    }
    copies.add(target);
    seen.set(node, copies);
    if (node.runtime) {
      markRuntimeVar(target);
      return;
    }
    copyOwnLeaves(node.leaves, target);
    for (const [key, child] of node.children) {
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        // A moved child keeps its identity in the input, even if the transform
        // returns a clone. Fall back to its recorded position for replacements.
        const current = node.source[key];
        const moved = isPlainContainer(current) ? captured.get(current) : undefined;
        restore(moved ?? child, (target as Record<string, VarValue>)[key], seen);
      }
    }
  }
  return (target: VarValue | undefined) => restore(snapshot, target);
}

// A transform may replace a register in place or return a JSON copy. Protect
// both the current result and the input reused on the next turn.
export function snapshotRuntimeVars(vars: Record<string, VarValue>) {
  const direct = variableSources.getStore() ? undefined : sourceScope({ vars });
  const keys = runtimeVarKeys(vars);
  const restore = snapshotDescendants(vars);
  return (transformed?: Record<string, VarValue>) => {
    carryRuntimeVars(keys, vars);
    carryRuntimeVars(keys, transformed);
    restore(vars);
    restore(transformed);
    // A transform can reorder only its copy, leaving no matching identity
    // or path. Direct calls lack the evaluator's configured source check.
    if (direct?.hasNestedInput) {
      variableSources.run(direct, () => {
        carryRuntimeVars(runtimeVarKeys(vars), vars);
        carryRuntimeVars(runtimeVarKeys(transformed), transformed);
      });
    }
  };
}

/** Whether `value` carries the register tag that `markRuntimeVar` applies. */
export function isRuntimeVarTagged(value: VarValue): boolean {
  return value !== null && typeof value === 'object' && runtimeVars.has(value);
}

/**
 * Whether a variable value is a plain object or an array, i.e. a container whose
 * nested entries should be walked. Buffers, dates and class instances are left
 * alone: only containers built from JSON/YAML test cases are rebuilt.
 */
function isPlainContainer(value: unknown): value is object {
  if (Array.isArray(value)) {
    return true;
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Scan synchronously so a large variable with no files never enters the async
// walker. Only scripts need a per-position result (their variable path is an input).
type SourceKind = 'none' | 'file' | 'script';

function scanSources(value: VarValue, kinds: Map<object, SourceKind>): SourceKind {
  if (typeof value === 'string' && value.startsWith('file://')) {
    return isJavascriptFile(value) || value.endsWith('.py') ? 'script' : 'file';
  }
  if (!isPlainContainer(value) || isRuntimeVarTagged(value)) {
    return 'none';
  }
  const cached = kinds.get(value);
  if (cached) {
    return cached;
  }
  kinds.set(value, 'none');
  let kind: SourceKind = 'none';
  for (const [key, child] of Object.entries(value)) {
    if (key === '_conversation' || isSettled(value, key, child)) {
      continue;
    }
    const next = scanSources(child, kinds);
    if (next === 'script' || kind === 'none') {
      kind = next;
    }
  }
  kinds.set(value, kind);
  return kind;
}

async function loadVariableSources(
  vars: Record<string, VarValue>,
  prompt: string,
  provider: ApiProvider | undefined,
  skipped: Set<string>,
  hasOpaqueInputs: boolean,
): Promise<void> {
  const mimeTypes = setLoadedFileMimeTypes(vars);
  const scope = variableSources.getStore();
  // A script can replace or delete a pending source. Never load the stale
  // reference or interpret its replacement as another source.
  for (const [name, value] of Object.entries(vars)) {
    if (skipped.has(name) || vars[name] !== value) {
      continue;
    }
    // A prior script may have copied model output into a later variable.
    if (isSettled(vars, name, value) || isRuntimeVarTagged(value) || isRuntimeSource(name, value)) {
      skipped.add(name);
      continue;
    }
    const load = async (path: string, ref: string) => {
      const script = ref.endsWith('.py') || isJavascriptFile(ref) || isPackagePath(ref);
      const finish = script ? trackTemplateWrites(vars, hasOpaqueInputs) : undefined;
      let result;
      try {
        result = await loadVarValue(vars, path, ref, prompt, provider, mimeTypes);
      } finally {
        finish?.();
      }
      if (script && hasOpaqueInputs && !scope?.unusedInputs) {
        // A script can synthesize part of a template from opaque input
        // and copy it to any key before a prompt function runs.
        skipped.add(name);
        if (scope) {
          scope.unusedInputs = false;
        }
      } else {
        rememberTemplate(name, result);
      }
      return result;
    };
    if (typeof value === 'string') {
      if (value.startsWith('file://') || isPackagePath(value)) {
        vars[name] = await load(name, value);
      }
      continue;
    }
    // A shared subtree can be trusted under one name and literal under another.
    const kinds = new Map<object, SourceKind>();
    const kind = scanSources(value, kinds);
    if (kind === 'none' || !isPlainContainer(value)) {
      continue;
    }
    const resolved = new Map<object, VarValue>();
    const active = new Set<object>();

    // Keep the top-level script context live. Copy nested containers before
    // descending so scripts see siblings and results already loaded.
    const visit = async (
      source: object,
      path: string,
      parent: Record<string, VarValue>,
      key: string,
    ): Promise<void> => {
      const sourceKind = kinds.get(source);
      if (
        !sourceKind ||
        sourceKind === 'none' ||
        active.has(source) ||
        isRuntimeVarTagged(source)
      ) {
        return;
      }
      const cached = resolved.get(source);
      if (cached !== undefined) {
        parent[key] = cached;
        return;
      }
      active.add(source);
      const copy = (Array.isArray(source) ? source.slice() : { ...source }) as Record<
        string,
        VarValue
      >;
      copyOwnLeaves(settledLeaves.get(source), copy);
      parent[key] = copy;
      for (const [childKey, child] of Object.entries(copy)) {
        if (
          childKey === '_conversation' ||
          copy[childKey] !== child ||
          isSettled(source, childKey, child)
        ) {
          continue;
        }
        const childPath = Array.isArray(source) ? `${path}[${childKey}]` : `${path}.${childKey}`;
        if (child && typeof child === 'object') {
          await visit(child, childPath, copy, childKey);
        } else if (
          typeof child === 'string' &&
          child.startsWith('file://') &&
          !isRuntimeSource(name, child)
        ) {
          copy[childKey] = await load(childPath, child);
        }
      }
      active.delete(source);
      if (sourceKind !== 'script') {
        resolved.set(source, copy);
      }
    };
    await visit(value, name, vars, name);
  }
  if (mimeTypes.size) {
    setLoadedFileMimeTypes(vars, mimeTypes);
  }
}

// Fill referenced remote columns once across the entire prompt.
// Never run a template engine on the inserted data or splice it into JSON.
function fillRemoteColumns(prompt: string, columns: ReadonlyMap<string, string>): string {
  if (!prompt.includes('{{') || getEnvBool('PROMPTFOO_DISABLE_TEMPLATING')) {
    return prompt;
  }
  const remaining = new Set(columns.keys());
  const fill = (text: string) =>
    text.replace(/\{\{\s*(\w+)\s*\}\}/g, (token, key) =>
      remaining.delete(key) ? columns.get(key)! : token,
    );
  let rendered: string;
  try {
    const parsed = JSON.parse(prompt, (_key, value) =>
      typeof value === 'string' ? fill(value) : value,
    );
    rendered = JSON.stringify(parsed);
  } catch {
    rendered = fill(prompt);
  }
  return remaining.size === columns.size ? prompt : rendered;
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
  // Direct callers (including strategies) may render without an evaluator row.
  // Snapshot their configured sources before scripts can copy runtime values.
  const scope = variableSources.getStore();
  if (!scope) {
    const direct = sourceScope({ vars });
    const runtime = [...(skipRenderVars ?? [])];
    for (const [key, value] of Object.entries(vars)) {
      if (isRuntimeVar(key) || isRuntimeVarTagged(value)) {
        runtime.push(key);
      }
    }
    if (runtime.length || direct.registers.size || direct.hasNestedInput) {
      return variableSources.run(direct, () =>
        renderPrompt(prompt, vars, nunjucksFilters, provider, runtime, options),
      );
    }
  }
  const skipped = new Set([...(skipRenderVars ?? []), ...(scope?.registers ?? [])]);
  for (const key of skipped) {
    // A second key can reference the very same object or one of its children.
    markRuntimeVar(vars[key]);
  }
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
  let basePrompt = prompt.raw;
  // Check now, because a script variable or the prompt function can remove it from `vars`.
  const receivesConversation =
    prompt.function &&
    (Array.isArray(vars._conversation) ||
      (vars._conversation !== undefined && promptFunctionUsesConversation(prompt)));

  // Scripts and prompt functions can see the entire row. Check it before
  // loading adds ordinary evaluation bookkeeping keys to the skip set.
  const hasOpaqueInputs =
    scope?.hasNestedInput || skipped.size > 0 || opaqueRuntimeKeys(vars).length > 0;
  if (
    scope?.unusedInputs &&
    (scope.hasNestedInput ||
      receivesConversation ||
      [...skipped].some((key) => !scope.registers.has(key)))
  ) {
    scope.unusedInputs = false;
  }
  await loadVariableSources(vars, basePrompt, provider, skipped, hasOpaqueInputs);

  // Apply prompt functions
  if (prompt.function) {
    const finish = receivesConversation ? undefined : trackTemplateWrites(vars, hasOpaqueInputs);
    // A function that reads protected data can return the data itself,
    // including text that happens to look like a complete set of slots.
    const projection = { unusedInputs: true };
    const restore =
      scope?.remoteColumns?.size && !receivesConversation && !options?.literalFunctionResult
        ? watchInputVars(vars, projection, Object.keys(vars))
        : undefined;
    const context = { vars, provider };
    // Reading only the column names can also construct a slot. Keep the
    // variable map itself cloneable, including in JavaScript prompt files.
    const restoreContext = restore && watchInputVars(context, projection, ['vars']);
    try {
      const result = await prompt.function(context);
      if (typeof result !== 'string' && (!result || typeof result !== 'object')) {
        throw new Error(`Prompt function must return a string or object, got ${typeof result}`);
      }
      const structured = typeof result === 'object' && 'prompt' in result ? result : undefined;
      const body = structured ? structured.prompt : result;
      basePrompt = typeof body === 'string' ? body : JSON.stringify(body);
      const config = structured?.config && { ...structured.config };

      // A JSON prompt can contain the vars object itself. Finish serialization
      // before deciding whether the function consumed any opaque data.
      if (
        options?.literalFunctionResult ||
        (scope && scope.registers.size > 0 && !scope.unusedInputs)
      ) {
        if (config && Object.keys(config).length) {
          throw new Error(
            'Move dynamic prompt config to static config when using generated literal variables.',
          );
        }
        return restore && projection.unusedInputs && scope?.remoteColumns
          ? fillRemoteColumns(basePrompt, scope.remoteColumns)
          : basePrompt;
      }
      if (config) {
        prompt.config = { ...prompt.config, ...config };
      }
    } finally {
      restoreContext?.();
      restore?.();
      finish?.();
    }
  }

  // Scripts and prompt functions can mutate existing keys or add new ones.
  // Check the values that will actually enter the template engine.
  for (const key of runtimeVarKeys(vars)) {
    skipped.add(key);
  }

  // Remove any trailing newlines from vars, as this tends to be a footgun for JSON prompts.
  for (const key of Object.keys(vars)) {
    if (typeof vars[key] === 'string' && !skipped.has(key)) {
      vars[key] = (vars[key] as string).replace(/\n$/, '');
    }
  }
  // Resolve variable mappings
  const varsResolvedFromSkipped = new Set<string>();
  resolveVariables(vars, [...skipped], varsResolvedFromSkipped, true);
  // The result can contain earlier model output, which must never run as a template.
  if (receivesConversation) {
    return basePrompt;
  }
  // Remember trusted templates after file loading and ordinary substitutions
  // for strategy re-renders. Never authorize a new file, package or injected value.
  if (scope) {
    for (const key of scope.references.keys()) {
      if (!skipped.has(key) && !varsResolvedFromSkipped.has(key)) {
        rememberTemplate(key, vars[key]);
      }
    }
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
  // Render prompt
  try {
    if (getEnvBool('PROMPTFOO_DISABLE_JSON_AUTOESCAPE')) {
      // Pre-process: auto-wrap in {% raw %} if partial Nunjucks tags detected
      basePrompt = autoWrapRawIfPartialNunjucks(basePrompt);
      return nunjucks.renderString(basePrompt, vars);
    }

    const parsed = JSON.parse(basePrompt);
    // The _raw_ prompt is valid JSON. That means that the user likely wants to substitute vars _within_ the JSON itself.
    // Recursively walk the JSON structure. If we find a string, render it with nunjucks.
    return JSON.stringify(renderVarsInObject(parsed, vars, nunjucks), null, 2);
  } catch (error) {
    // Retrying with the whole prompt would run the failed custom filter again.
    if (inCustomFilter) {
      throw error;
    }
    // Vars values can be template strings, so we need to render them first:
    const renderedVars = Object.fromEntries(
      Object.entries(vars).map(([key, value]) => {
        if (typeof value !== 'string' || skipped.has(key) || varsResolvedFromSkipped.has(key)) {
          return [key, value];
        }

        if (referencesUndefinedVariables(value, vars)) {
          return [key, value];
        }

        return [key, nunjucks.renderString(autoWrapRawIfPartialNunjucks(value), vars)];
      }),
    );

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
  const before = hookName === 'beforeAll' || hookName === 'beforeEach';
  if (before) {
    // Reusable suites and sibling dispatches can share nested variables.
    // Detach those maps while retaining live providers and prompt functions.
    updatedContext = mapHookLiveValues(hookName, context, (value) => value);
  }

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

    const classify = before ? captureHookSources(updatedContext as BeforeHookContext) : undefined;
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
    classify?.(updatedContext as BeforeHookContext);
  }

  return updatedContext;
}
