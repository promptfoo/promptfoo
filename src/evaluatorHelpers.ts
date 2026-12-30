import fs from 'fs/promises';
import * as path from 'path';

import nunjucksLib from 'nunjucks';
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
  collectTemplateFreeSymbols,
  extractVariablesFromTemplate,
  getNunjucksEngine,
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

// Bound the cumulative string growth across both substitution phases. Input
// strings themselves do not count toward this budget.
const MAX_VARIABLE_EXPANSION = 8 * 1024 * 1024;

type NunjucksRuntimeWithSuppress = {
  suppressValue?: (val: unknown, autoescape: boolean) => unknown;
  memberLookup?: (obj: unknown, val: unknown) => unknown;
};

type NunjucksOutputChild = {
  value?: unknown;
};

type NunjucksOutputNode = {
  children: NunjucksOutputChild[];
  lineno: number;
  colno: number;
};

type NunjucksCompilerInstance = {
  buffer: string;
  throwOnUndefined?: boolean;
  _emit: (code: string) => void;
  _emitLine: (code: string) => void;
  compileLiteral: (node: NunjucksOutputChild, frame: unknown) => void;
  compile: (node: NunjucksOutputChild, frame: unknown) => void;
};

type NunjucksCompilerProto = {
  compileOutput?: (
    this: NunjucksCompilerInstance,
    node: NunjucksOutputNode,
    frame: unknown,
  ) => void;
};

type NunjucksInternals = {
  runtime?: NunjucksRuntimeWithSuppress;
  compiler?: { Compiler?: { prototype?: NunjucksCompilerProto } };
  nodes?: { TemplateData?: new (...args: unknown[]) => unknown };
};

class VariableExpansionError extends Error {}

type ExpansionBudget = {
  charge: (key: string, addedLength: number) => void;
  assertCanAllocate: (key: string, projectedLength: number) => void;
};

function createExpansionBudget(limit = MAX_VARIABLE_EXPANSION): ExpansionBudget {
  let remaining = limit;
  const fail = (key: string): never => {
    throw new VariableExpansionError(
      `Variable expansion exceeded ${limit} characters while resolving "${key}". Reduce repeated variable references or the size of substituted values.`,
    );
  };
  return {
    charge(key: string, addedLength: number): void {
      remaining -= Math.max(0, addedLength);
      if (remaining < 0) {
        fail(key);
      }
    },
    assertCanAllocate(key: string, projectedLength: number): void {
      if (projectedLength > remaining) {
        fail(key);
      }
    },
  };
}

function estimateJoinedLength(
  items: readonly unknown[],
  separatorLength: number,
  check: (projected: number) => void,
  attr?: string,
): number {
  let total = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) {
      total += separatorLength;
    }
    const raw = items[i];
    const item =
      attr && raw != null && typeof raw === 'object' ? (raw as Record<string, unknown>)[attr] : raw;
    total += typeof item === 'string' ? item.length : item == null ? 0 : String(item).length;
    check(total);
  }
  return total;
}

function estimateStringReplaceAllLength(
  source: string,
  search: string,
  replacement: string,
  check: (projected: number) => void,
): number {
  if (replacement.length <= search.length) {
    return source.length;
  }
  if (search.length === 0) {
    const projected = source.length + (source.length + 1) * replacement.length;
    check(projected);
    return projected;
  }
  const delta = replacement.length - search.length;
  let total = source.length;
  let pos = source.indexOf(search);
  while (pos !== -1) {
    total += delta;
    check(total);
    pos = source.indexOf(search, pos + search.length);
  }
  return total;
}

function checkAllocatingMethodBeforeCall(
  obj: unknown,
  prop: unknown,
  args: readonly unknown[],
  check: (projected: number) => void,
): void {
  if (typeof obj === 'string') {
    if (prop === 'repeat') {
      const count = Math.floor(Number(args[0]));
      if (Number.isFinite(count) && count > 0) {
        check(obj.length * count);
      }
      return;
    }
    if (prop === 'padStart' || prop === 'padEnd') {
      const targetLength = Math.floor(Number(args[0]));
      if (Number.isFinite(targetLength) && targetLength > obj.length) {
        check(targetLength);
      }
      return;
    }
    if (prop === 'concat') {
      let total = obj.length;
      for (const arg of args) {
        total += typeof arg === 'string' ? arg.length : String(arg).length;
        check(total);
      }
      return;
    }
    if (prop === 'replaceAll' && typeof args[0] === 'string' && typeof args[1] === 'string') {
      estimateStringReplaceAllLength(obj, args[0], args[1], check);
      return;
    }
    if (prop === 'replace' && typeof args[0] === 'string' && typeof args[1] === 'string') {
      check(obj.length + Math.max(0, args[1].length - args[0].length));
      return;
    }
    if (
      prop === 'toUpperCase' ||
      prop === 'toLowerCase' ||
      prop === 'toLocaleUpperCase' ||
      prop === 'toLocaleLowerCase'
    ) {
      check(obj.length);
    }
    return;
  }
  if (Array.isArray(obj) && prop === 'join') {
    const sep = args[0] === undefined ? ',' : String(args[0]);
    estimateJoinedLength(obj, sep.length, check);
  }
}

function getStringVarsSize(vars: Record<string, VarValue>): number {
  let inputSize = 0;
  for (const value of Object.values(vars)) {
    if (typeof value === 'string') {
      inputSize += value.length;
    }
  }
  return inputSize;
}

function createBoundedNunjucksEngine(
  nunjucks: ReturnType<typeof getNunjucksEngine>,
  defaultVars: Record<string, VarValue>,
  key: string,
  budget: ExpansionBudget,
): ReturnType<typeof getNunjucksEngine> {
  return Object.assign(Object.create(nunjucks), {
    renderString: (template: string, context?: Record<string, unknown>) =>
      renderStringBounded(
        nunjucks,
        template,
        (context as Record<string, VarValue> | undefined) ?? defaultVars,
        key,
        budget,
      ),
  }) as ReturnType<typeof getNunjucksEngine>;
}

function renderStringBounded(
  nunjucks: ReturnType<typeof getNunjucksEngine>,
  template: string,
  vars: Record<string, VarValue>,
  key: string,
  budget: ExpansionBudget,
): string {
  const internals = nunjucksLib as unknown as NunjucksInternals;
  const runtime = internals.runtime;
  const originalSuppressValue =
    runtime && typeof runtime.suppressValue === 'function' ? runtime.suppressValue : undefined;
  const originalMemberLookup =
    runtime && typeof runtime.memberLookup === 'function' ? runtime.memberLookup : undefined;
  const originalGetFilter =
    typeof nunjucks.getFilter === 'function' ? nunjucks.getFilter : undefined;
  const compilerProto = internals.compiler?.Compiler?.prototype;
  const originalCompileOutput =
    compilerProto && typeof compilerProto.compileOutput === 'function'
      ? compilerProto.compileOutput
      : undefined;
  const TemplateData = internals.nodes?.TemplateData;
  let freeAllowance = template.length;
  let meteredOutput = 0;
  let budgetError: VariableExpansionError | undefined;

  const checkProjectedAllocation = (projected: number): void => {
    const chargeable = Math.max(0, projected - freeAllowance);
    if (chargeable > 0) {
      try {
        budget.assertCanAllocate(key, chargeable);
      } catch (error) {
        if (error instanceof VariableExpansionError) {
          budgetError = error;
        }
        throw error;
      }
    }
  };

  if (runtime && originalSuppressValue) {
    if (compilerProto && originalCompileOutput && TemplateData) {
      compilerProto.compileOutput = function boundedCompileOutput(
        node: NunjucksOutputNode,
        frame: unknown,
      ) {
        for (const child of node.children) {
          if (child instanceof TemplateData) {
            if (child.value) {
              this._emit(`${this.buffer} += runtime.suppressValue(`);
              this.compileLiteral(child, frame);
              this._emitLine(', false);');
            }
          } else {
            this._emit(`${this.buffer} += runtime.suppressValue(`);
            if (this.throwOnUndefined) {
              this._emit('runtime.ensureDefined(');
            }
            this.compile(child, frame);
            if (this.throwOnUndefined) {
              this._emit(`,${node.lineno},${node.colno})`);
            }
            this._emit(', env.opts.autoescape);\n');
          }
        }
      };
    }

    if (originalMemberLookup) {
      runtime.memberLookup = function boundedMemberLookup(obj: unknown, val: unknown) {
        const lookedUp = originalMemberLookup.call(this, obj, val);
        if (typeof lookedUp !== 'function') {
          return lookedUp;
        }
        return function guardedMemberCall(this: unknown, ...args: unknown[]) {
          checkAllocatingMethodBeforeCall(obj, val, args, checkProjectedAllocation);
          return lookedUp.apply(this, args);
        };
      };
    }

    if (originalGetFilter) {
      nunjucks.getFilter = function boundedGetFilter(name: string) {
        const filter = originalGetFilter.call(this, name);
        if (name !== 'join' && name !== 'replace') {
          return filter;
        }
        return function guardedFilter(this: unknown, ...args: unknown[]) {
          if (name === 'join' && Array.isArray(args[0])) {
            const sep = args[1] === undefined ? '' : String(args[1]);
            const attr = typeof args[2] === 'string' ? args[2] : undefined;
            estimateJoinedLength(args[0], sep.length, checkProjectedAllocation, attr);
          } else if (
            name === 'replace' &&
            typeof args[0] === 'string' &&
            typeof args[1] === 'string' &&
            typeof args[2] === 'string'
          ) {
            estimateStringReplaceAllLength(args[0], args[1], args[2], checkProjectedAllocation);
          }
          return filter.apply(this, args);
        };
      };
    }

    runtime.suppressValue = function boundedSuppressValue(val: unknown, autoescape: boolean) {
      const result = originalSuppressValue.call(this, val, autoescape);
      const length =
        typeof result === 'string' ? result.length : result == null ? 0 : String(result).length;
      if (length > 0) {
        meteredOutput += length;
        const fromFree = Math.min(freeAllowance, length);
        freeAllowance -= fromFree;
        const chargeable = length - fromFree;
        if (chargeable > 0) {
          try {
            budget.charge(key, chargeable);
          } catch (error) {
            if (error instanceof VariableExpansionError) {
              budgetError = error;
            }
            throw error;
          }
        }
      }
      return result;
    };
  }

  let rendered: string;
  try {
    rendered = nunjucks.renderString(template, vars);
  } catch (error) {
    if (budgetError) {
      throw budgetError;
    }
    throw error;
  } finally {
    if (originalGetFilter) {
      nunjucks.getFilter = originalGetFilter;
    }
    if (runtime && originalMemberLookup) {
      runtime.memberLookup = originalMemberLookup;
    }
    if (compilerProto && originalCompileOutput) {
      compilerProto.compileOutput = originalCompileOutput;
    }
    if (runtime && originalSuppressValue) {
      runtime.suppressValue = originalSuppressValue;
    }
  }

  const extraGrowth = rendered.length - template.length - meteredOutput;
  if (extraGrowth > 0) {
    budget.charge(key, extraGrowth);
  }
  return rendered;
}

type VariableDependencyScan = {
  references: Set<string>;
  freeOutputOffsets?: Set<number>;
};

function scanVariableDependencies(value: string, regex: RegExp): VariableDependencyScan {
  const references = new Set<string>();
  const analysis =
    value.includes('{%') || value.includes('{#') ? collectTemplateFreeSymbols(value) : null;
  for (const match of value.matchAll(regex)) {
    const name = match[1];
    if (analysis !== null && !analysis.freeOutputOffsets.has(match.index)) {
      continue;
    }
    references.add(name);
  }
  return analysis ? { references, freeOutputOffsets: analysis.freeOutputOffsets } : { references };
}

function addDependent(dependents: Map<string, Set<string>>, target: string, parent: string): void {
  let parents = dependents.get(target);
  if (!parents) {
    parents = new Set<string>();
    dependents.set(target, parents);
  }
  parents.add(parent);
}

function updateVariableDependencies(
  key: string,
  previousReferences: Set<string>,
  nextReferences: Set<string>,
  dependencies: Map<string, Set<string>>,
  dependents: Map<string, Set<string>>,
): void {
  dependencies.set(key, nextReferences);
  for (const oldRef of previousReferences) {
    if (!nextReferences.has(oldRef)) {
      dependents.get(oldRef)?.delete(key);
    }
  }
  for (const newRef of nextReferences) {
    if (!previousReferences.has(newRef) && dependencies.has(newRef)) {
      addDependent(dependents, newRef, key);
    }
  }
}

function canReach(
  dependencies: Map<string, Set<string>>,
  dependents: Map<string, Set<string>>,
  start: string,
  target: string,
): boolean {
  if (start === target) {
    return true;
  }
  const targetParents = dependents.get(target);
  const startDeps = dependencies.get(start);
  if (!targetParents || targetParents.size === 0 || !startDeps || startDeps.size === 0) {
    return false;
  }
  const visited = new Set<string>([target]);
  const stack = [...targetParents];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === start) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    const parents = dependents.get(current);
    if (parents) {
      for (const parent of parents) {
        if (!visited.has(parent)) {
          stack.push(parent);
        }
      }
    }
  }
  return false;
}

function markCyclicAncestors(
  start: string,
  dependents: Map<string, Set<string>>,
  cyclicVars: Set<string>,
): void {
  if (cyclicVars.has(start)) {
    return;
  }
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (cyclicVars.has(current)) {
      continue;
    }
    cyclicVars.add(current);
    const parents = dependents.get(current);
    if (parents) {
      for (const parent of parents) {
        if (!cyclicVars.has(parent)) {
          stack.push(parent);
        }
      }
    }
  }
}

function buildVariableDependencies(
  variables: Record<string, VarValue>,
  regex: RegExp,
  isSkipped: (key: string) => boolean,
): {
  dependencies: Map<string, Set<string>>;
  freeOutputOffsetsByKey: Map<string, Set<number>>;
} {
  const dependencies = new Map<string, Set<string>>();
  const freeOutputOffsetsByKey = new Map<string, Set<number>>();
  for (const [key, value] of Object.entries(variables)) {
    if (typeof value === 'string' && !isSkipped(key)) {
      const scan = scanVariableDependencies(value, regex);
      dependencies.set(key, scan.references);
      if (scan.freeOutputOffsets) {
        freeOutputOffsetsByKey.set(key, scan.freeOutputOffsets);
      }
    }
  }
  return { dependencies, freeOutputOffsetsByKey };
}

function findCyclicVariables(
  dependencies: Map<string, Set<string>>,
  dependents: Map<string, Set<string>>,
): Set<string> {
  const remainingReferences = new Map<string, number>();
  const ready: string[] = [];
  for (const [key, references] of dependencies) {
    let count = 0;
    for (const name of references) {
      // Only ordinary string variables are vertices. Other names cannot form cycles.
      if (!dependencies.has(name)) {
        continue;
      }
      count++;
      addDependent(dependents, name, key);
    }
    remainingReferences.set(key, count);
    if (count === 0) {
      ready.push(key);
    }
  }

  const cyclicVars = new Set(dependencies.keys());
  while (ready.length > 0) {
    const key = ready.pop()!;
    cyclicVars.delete(key);
    for (const parent of dependents.get(key) ?? []) {
      const remaining = remainingReferences.get(parent)! - 1;
      remainingReferences.set(parent, remaining);
      if (remaining === 0) {
        ready.push(parent);
      }
    }
  }

  return cyclicVars;
}

export function resolveVariables(
  variables: Record<string, VarValue>,
  skipResolveVars?: string[],
  varsResolvedFromSkipped?: Set<string>,
): Record<string, VarValue> {
  resolveVariableReferences(variables, skipResolveVars, varsResolvedFromSkipped);
  return variables;
}

// The text renderer must also leave cycles and aliases leading to them literal.
function resolveVariableReferences(
  variables: Record<string, VarValue>,
  skipResolveVars?: string[],
  varsResolvedFromSkipped?: Set<string>,
  budget: ExpansionBudget = createExpansionBudget(),
): ReadonlySet<string> {
  const regex = /\{\{\s*(\w+)\s*\}\}/g; // Matches {{variableName}}, {{ variableName }}, etc.
  const skippedVars = new Set(skipResolveVars);
  const resolvedFromSkipped = varsResolvedFromSkipped ?? new Set<string>();
  const isSkipped = (key: string) => skippedVars.has(key) || resolvedFromSkipped.has(key);
  const { dependencies, freeOutputOffsetsByKey } = buildVariableDependencies(
    variables,
    regex,
    isSkipped,
  );
  const dependents = new Map<string, Set<string>>();
  const cyclicVars = findCyclicVariables(dependencies, dependents);

  // Finish ordinary aliases before copying skipped values. Once copied, their
  // contents must remain opaque, even when they contain valid variable names.
  for (const resolveSkipped of [false, true]) {
    let resolved: boolean;
    let iterations = 0;
    do {
      resolved = true;
      for (const [key, previousReferences] of dependencies) {
        const value = variables[key];
        if (typeof value !== 'string' || resolvedFromSkipped.has(key) || !value.includes('{{')) {
          continue;
        }
        const freeOutputOffsets = freeOutputOffsetsByKey.get(key);
        const inheritedDependencies = new Set(previousReferences);
        let referencesSkipped = false;
        // A replacer function keeps `$&`, `$'` and `` $` `` in the value literal.
        const newValue = value.replace(
          regex,
          (placeholder: string, varName: string, offset: number) => {
            if (
              !previousReferences.has(varName) ||
              (freeOutputOffsets !== undefined && !freeOutputOffsets.has(offset))
            ) {
              return placeholder;
            }
            const replacement = Object.prototype.hasOwnProperty.call(variables, varName)
              ? variables[varName]
              : undefined;
            const opaque = isSkipped(varName);
            if (
              replacement === undefined ||
              opaque !== resolveSkipped ||
              (!opaque && cyclicVars.has(varName))
            ) {
              return placeholder;
            }
            referencesSkipped ||= opaque;
            if (!opaque) {
              dependencies.get(varName)?.forEach((name) => inheritedDependencies.add(name));
            }
            const text = String(replacement);
            // Charge before replace can assemble the expanded string.
            budget.charge(key, text.length - placeholder.length);
            return text;
          },
        );
        if (referencesSkipped) {
          resolvedFromSkipped.add(key);
        }
        if (newValue === value) {
          continue;
        }
        variables[key] = newValue;
        resolved = false;

        if (resolveSkipped) {
          continue;
        }
        const scan = scanVariableDependencies(newValue, regex);
        if (scan.freeOutputOffsets) {
          freeOutputOffsetsByKey.set(key, scan.freeOutputOffsets);
        } else {
          freeOutputOffsetsByKey.delete(key);
        }
        const references = scan.references;
        updateVariableDependencies(key, previousReferences, references, dependencies, dependents);
        // Inlining an acyclic dependency can only carry over existing
        // paths. Only mark `key` and its ancestors cyclic when a newly
        // assembled reference reaches `key` or enters an already-cyclic
        // subgraph.
        let newlyCyclic = false;
        for (const name of references) {
          if (!dependencies.has(name) || inheritedDependencies.has(name)) {
            continue;
          }
          if (cyclicVars.has(name) || canReach(dependencies, dependents, name, key)) {
            newlyCyclic = true;
            break;
          }
        }
        if (newlyCyclic) {
          markCyclicAncestors(key, dependents, cyclicVars);
        }
      }
      iterations++;
    } while (!resolved && iterations < 5);
  }

  return cyclicVars;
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
  const initialInputSize = getStringVarsSize(vars);
  const varsResolvedFromSkipped = new Set<string>();
  const expansionBudget = createExpansionBudget();
  const cyclicVars = resolveVariableReferences(
    vars,
    skipRenderVars,
    varsResolvedFromSkipped,
    expansionBudget,
  );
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
  const promptExpansionLimit = MAX_VARIABLE_EXPANSION + initialInputSize;
  try {
    if (getEnvBool('PROMPTFOO_DISABLE_JSON_AUTOESCAPE')) {
      // Pre-process: auto-wrap in {% raw %} if partial Nunjucks tags detected
      basePrompt = autoWrapRawIfPartialNunjucks(basePrompt);
      return renderStringBounded(
        nunjucks,
        basePrompt,
        vars,
        'prompt',
        createExpansionBudget(promptExpansionLimit),
      );
    }

    const parsed = JSON.parse(basePrompt);
    // The _raw_ prompt is valid JSON. That means that the user likely wants to substitute vars _within_ the JSON itself.
    // Recursively walk the JSON structure. If we find a string, render it with nunjucks.
    const boundedEngine = createBoundedNunjucksEngine(
      nunjucks,
      vars,
      'prompt',
      createExpansionBudget(promptExpansionLimit),
    );
    return JSON.stringify(renderVarsInObject(parsed, vars, boundedEngine), null, 2);
  } catch (error) {
    // Retrying with the whole prompt would run the failed custom filter again.
    if (inCustomFilter || error instanceof VariableExpansionError) {
      throw error;
    }
    // Vars values can be template strings, so we need to render them first:
    const renderedVars = Object.fromEntries(
      Object.entries(vars).map(([key, value]) => {
        if (
          typeof value !== 'string' ||
          skipRenderVars?.includes(key) ||
          varsResolvedFromSkipped.has(key) ||
          cyclicVars.has(key) ||
          (!value.includes('{{') && !value.includes('{%') && !value.includes('{#'))
        ) {
          return [key, value];
        }

        if (referencesUndefinedVariables(value, vars)) {
          return [key, value];
        }

        return [
          key,
          renderStringBounded(
            nunjucks,
            autoWrapRawIfPartialNunjucks(value),
            vars,
            key,
            expansionBudget,
          ),
        ];
      }),
    );

    // Pre-process: auto-wrap in {% raw %} if partial Nunjucks tags detected
    basePrompt = autoWrapRawIfPartialNunjucks(basePrompt);
    // Note: Explicitly not using `renderVarsInObject` as it will re-call `renderString`; each call will
    // strip Nunjucks Tags, which breaks using raw (https://mozilla.github.io/nunjucks/templating.html#raw) e.g.
    // {% raw %}{{some_string}}{% endraw %} -> {{some_string}} -> ''
    return renderStringBounded(
      nunjucks,
      basePrompt,
      renderedVars,
      'prompt',
      createExpansionBudget(promptExpansionLimit),
    );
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
