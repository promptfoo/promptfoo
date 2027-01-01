import { isDeepStrictEqual } from 'node:util';
import * as fs from 'fs';
import { access } from 'fs/promises';
import * as path from 'path';

import { parse as csvParse } from 'csv-parse/sync';
import { escape as escapeGlob, globSync, hasMagic } from 'glob/raw';
import nunjucks from 'nunjucks';
import cliState from '../cliState';
import { getLiteralVarNames, processConfigField } from '../contracts/literalVars';
import {
  getEnvBool,
  getEnvOverrides,
  getProcessEnv,
  isTemplateProcessEnvDisabled,
} from '../envars';
import { importModule } from '../esm';
import logger from '../logger';
import { runPython } from '../python/pythonUtils';
import { isAudioFile, isImageFile, isJavascriptFile, isVideoFile } from './fileExtensions';
import { localFilePath, parseFileUrl, parsePromptScriptPath } from './functions/loadFunction';
import { relativeFilePath, safeJoin, safeResolve } from './pathUtils';
import { renderVarsInObject } from './render';
import { loadYaml } from './yamlLoad';

import type { NunjucksFilterMap, OutputFile, TestCase, VarValue } from '../types';

export { localFilePath };

export function isVariableSource(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value.startsWith('file://') || value.startsWith('package:') || /\{[{%#]/.test(value))
  );
}

export function nestedFilePath(reference: string): string | undefined {
  const { filePath } = parseFileUrl(reference);
  const extension = path.extname(filePath).toLowerCase();
  if (
    isJavascriptFile(filePath) ||
    extension === '.py' ||
    extension === '.pdf' ||
    isImageFile(filePath) ||
    isVideoFile(filePath) ||
    isAudioFile(filePath)
  ) {
    return;
  }
  return filePath;
}

// Only the reader knows which alternatives it decoded. Keep the original
// authored strings in process. A copied or changed list stays data by default.
const authored = new WeakMap<unknown[], { name: string; entries: (string | undefined)[] }>();

export function recordChoices(name: string, raw: unknown[], loaded: unknown[]) {
  authored.set(loaded, {
    name,
    entries: raw.map((item) =>
      typeof item === 'string' && !item.startsWith('file://') ? item : undefined,
    ),
  });
}

export function authoredChoices(name: string, values: unknown[]) {
  const source = authored.get(values);
  return source?.name === name ? source.entries : undefined;
}

// A config clone or serialized hook can lose the array identity. A JS hook
// can also borrow a list from another row. Keep only this row's choices.
export function restoreFileChoices(row: Pick<TestCase, 'vars'>, original: TestCase['vars']) {
  for (const [name, value] of Object.entries(row.vars ?? {})) {
    const before = original?.[name];
    if (!Array.isArray(value) || value === before) {
      continue;
    }
    const source = Array.isArray(before) && authored.get(before);
    if (source || authored.has(value)) {
      const copy = value.slice();
      row.vars = { ...row.vars, [name]: copy };
      if (source && source.name === name) {
        authored.set(copy, source);
      }
    }
  }
}

// A shared object can occur both as a normal input and under literal keys.
// Remember cycles and aliases separately for each policy and base directory.
export function fileReferenceCache(root?: object, result = root) {
  const views = new Map<string, WeakMap<object, object>>();
  return (literalKeys?: string[], basePath?: string) => {
    const policy = literalKeys?.length || basePath ? JSON.stringify([basePath, literalKeys]) : '';
    let seen = views.get(policy);
    if (!seen) {
      seen = new WeakMap();
      if (root && result) {
        seen.set(root, result);
      }
      views.set(policy, seen);
    }
    return seen;
  };
}

// Match the evaluator's vars spread when filtering and evaluating scenarios.
export function variableSourceMarkers<Row extends Pick<TestCase, 'vars' | 'metadata'>>(
  ...layers: (Row | undefined)[]
) {
  const loadedKeys = (row: Row) => getLiteralVarNames(row, 'vars', 'varsFileKeys') ?? [];
  const remote = layers.some((layer) => layer?.metadata?.__promptfoo?.remote);
  const imported = layers.some((layer) => layer && loadedKeys(layer).length);
  const literal = layers.some((layer) => layer && getLiteralVarNames(layer)?.length);
  const text = layers.some((layer) => layer?.metadata?.__promptfoo?.hasTextFileInputs);
  if (!remote && !imported && !literal && !text) {
    return;
  }

  // Mirror the vars spread. A hook may have removed a value but left its
  // marker behind, so only the layer supplying the final value can mark it.
  const owners = new Map<string, Row>();
  for (const layer of layers) {
    if (layer) {
      for (const name of Object.keys(layer.vars ?? {})) {
        owners.set(name, layer);
      }
    }
  }
  const winningKeys = (getKeys: (layer: Row) => string[] | undefined) =>
    layers.flatMap((layer) =>
      layer ? (getKeys(layer) ?? []).filter((name) => owners.get(name) === layer) : [],
    );
  // Explicit empty lists clear inherited markers for overridden variables.
  return {
    owners,
    winningKeys,
    markers: {
      ...(imported && { varsFileKeys: winningKeys(loadedKeys) }),
      ...(literal && { literalVars: winningKeys(getLiteralVarNames) }),
      // Text-cell provenance is row-wide. Keep it while that layer
      // contributes any input to the transform, including inherited data.
      ...(text && {
        hasTextFileInputs: [...owners.values()].some(
          (owner) => owner.metadata?.__promptfoo?.hasTextFileInputs,
        ),
      }),
      ...(remote && { remote: true }),
    },
  };
}

export function markExpandedChoices(row: TestCase, choices: object) {
  const imported = getLiteralVarNames(row, 'vars', 'varsFileKeys');
  if (imported?.length) {
    const remaining = imported.filter(
      (name) => !Object.prototype.hasOwnProperty.call(choices, name),
    );
    row.metadata = {
      ...row.metadata,
      __promptfoo: { ...row.metadata?.__promptfoo, varsFileKeys: remaining },
    };
  }
}

export function isFileContainer(value: unknown): value is object {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

export function containsFileReference(input: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof input === 'string') {
    return input.startsWith('file://');
  }
  if (!isFileContainer(input) || seen.has(input)) {
    return false;
  }
  seen.add(input);
  return Object.values(input).some((child) => containsFileReference(child, seen));
}

/** Validate a saved variable choice against the current test. Expand each configured glob at most once. */
export function configuredVariableChoices(basePath = cliState.basePath) {
  if (getEnvBool('PROMPTFOO_DISABLE_VAR_EXPANSION')) {
    return;
  }
  const matches = new Map<string, Set<string>>();
  return (test: TestCase, name: string, choice: VarValue): VarValue | undefined => {
    if (test.metadata?.__promptfoo?.remote || getLiteralVarNames(test)?.includes(name)) {
      return;
    }
    const value = test.vars?.[name];
    const imported = getLiteralVarNames(test, 'vars', 'varsFileKeys')?.includes(name);
    if (Array.isArray(value) && typeof value[0] === 'string') {
      // Use the configured object, never a structured value from the report.
      if (!imported) {
        return value.find((item) => isDeepStrictEqual(item, choice));
      }
      const entries = authoredChoices(name, value);
      // A report has no choice index. If the text also came from a file, keep it literal.
      return typeof choice === 'string' &&
        value.includes(choice) &&
        value.every((item, index) => item !== choice || entries?.[index] === choice)
        ? choice
        : undefined;
    }
    if (
      imported ||
      typeof value !== 'string' ||
      !value.startsWith('file://') ||
      typeof choice !== 'string' ||
      !choice.startsWith('file://')
    ) {
      return;
    }
    const pattern = localFilePath(value);
    if (!hasMagic(pattern, { magicalBraces: true, windowsPathsNoEscape: true })) {
      return;
    }
    if (!matches.has(pattern)) {
      matches.set(
        pattern,
        new Set(
          globSync(pattern, {
            cwd: basePath || process.cwd(),
            windowsPathsNoEscape: true,
          }),
        ),
      );
    }
    return matches.get(pattern)?.has(localFilePath(choice)) ? choice : undefined;
  };
}

const loadedFileMimeTypes = Symbol('loadedFileMimeTypes');
type VarsWithFileMimeTypes = Record<string, unknown> & {
  [loadedFileMimeTypes]?: ReadonlyMap<string, string>;
};

/** Preserve loaded-file provenance through object copies, outside serialized vars. */
export function setLoadedFileMimeTypes(
  vars: Record<string, unknown>,
  mimeTypes?: ReadonlyMap<string, string>,
): Map<string, string> {
  const current = (vars as VarsWithFileMimeTypes)[loadedFileMimeTypes];
  const next = new Map(mimeTypes);
  if (!mimeTypes) {
    // Rerenders keep only unchanged loaded values. Each render owns a fresh map so
    // pruning or loading another file cannot mutate a sibling copy of vars.
    for (const value of Object.values(vars)) {
      if (typeof value === 'string') {
        const mimeType = current?.get(value);
        if (mimeType) {
          next.set(value, mimeType);
        }
      }
    }
  }
  if (next.size > 0) {
    Object.defineProperty(vars, loadedFileMimeTypes, {
      value: next,
      enumerable: true,
      configurable: true,
    });
  } else {
    delete (vars as VarsWithFileMimeTypes)[loadedFileMimeTypes];
  }
  return next;
}

export function getLoadedFileMimeType(
  vars: Record<string, unknown>,
  value: string,
): string | undefined {
  return (vars as VarsWithFileMimeTypes)[loadedFileMimeTypes]?.get(value);
}

/**
 * Returns true if the path is accessible. ENOENT (and ENOTDIR, which Node
 * surfaces when a path component isn't a directory) yield false; other errors
 * such as EACCES/EPERM are rethrown so permission problems remain visible.
 */
export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    throw err;
  }
}

/**
 * Simple Nunjucks engine specifically for file paths
 * This function is separate from the main getNunjucksEngine to avoid circular dependencies
 */
export function getNunjucksEngineForFilePath(): nunjucks.Environment {
  const env = nunjucks.configure({
    autoescape: false,
  });

  // Add environment variables as template globals
  env.addGlobal('env', {
    ...(isTemplateProcessEnvDisabled() ? {} : getProcessEnv()),
    ...Object.fromEntries(
      Object.entries(getEnvOverrides() ?? {}).filter(([, value]) => value !== undefined),
    ),
  });

  return env;
}

/** Decode external data consistently for literal paths and glob matches. */
function parseExternalFileContents(contents: string, filePath: string) {
  if (filePath.endsWith('.json')) {
    return JSON.parse(contents.replace(/^\uFEFF/, ''));
  }
  if (filePath.endsWith('.yaml') || filePath.endsWith('.yml')) {
    return loadYaml(contents);
  }
  if (filePath.endsWith('.csv')) {
    const records = csvParse<Record<string, string>>(contents, { bom: true, columns: true });
    // A single CSV column represents a list of values.
    if (records.length > 0 && Object.keys(records[0]).length === 1) {
      return records.map((record) => Object.values(record)[0]);
    }
    return records;
  }
  return contents;
}

function readExternalGlob(basePath: string, resolvedPath: string): unknown[] {
  // Only the reference is a pattern. Even brace sets in the base directory are literal.
  const pattern = path.resolve(
    escapeGlob(basePath, { windowsPathsNoEscape: true, magicalBraces: true }),
    relativeFilePath(basePath, resolvedPath),
  );
  const matches = globSync(pattern, { windowsPathsNoEscape: true });
  if (matches.length === 0) {
    throw new Error(`No files found matching pattern: ${resolvedPath}`);
  }

  return matches.flatMap((file): unknown => {
    let contents: string;
    try {
      contents = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        logger.debug(`File disappeared during glob expansion: ${file}`);
        return [];
      }
      throw error;
    }
    const parsed = parseExternalFileContents(contents, file);
    // Empty YAML contributes no rows. JSON null is a value.
    return (file.endsWith('.yaml') || file.endsWith('.yml')) && parsed == null ? [] : parsed;
  });
}

interface ExternalFileLoadOptions {
  /** The caller already rendered the path; do not evaluate templates introduced by its values. */
  skipPathRendering?: boolean;
}

/**
 * Loads content from an external file if the input is a file path, otherwise
 * returns the input as-is. Supports Nunjucks templating for file paths.
 *
 * @param filePath - The input to process. Can be a file path string starting with "file://",
 * an array of file paths, or any other type of data.
 * @param context - Optional context to control file loading behavior. 'assertion' context
 * preserves Python/JS file references instead of loading their content.
 * @param options - Controls whether already-rendered file paths are preserved literally.
 * @returns The loaded content if the input was a file path, otherwise the original input.
 * For JSON and YAML files, the content is parsed into an object.
 * For other file types, the raw file content is returned as a string.
 *
 * @throws {Error} If the specified file does not exist.
 */
export function maybeLoadFromExternalFile(
  filePath: string | object | Function | undefined | null,
  context?: 'assertion' | 'general' | 'vars',
  options?: ExternalFileLoadOptions,
) {
  if (Array.isArray(filePath)) {
    return filePath.map((item): unknown => maybeLoadFromExternalFile(item, context, options));
  }

  if (typeof filePath !== 'string' || !filePath.startsWith('file://')) {
    return filePath;
  }

  // Render the file path using Nunjucks
  const renderedFilePath =
    options?.skipPathRendering || getEnvBool('PROMPTFOO_DISABLE_TEMPLATING')
      ? filePath
      : getNunjucksEngineForFilePath().renderString(filePath, {});

  // Parse the file URL to extract file path and function name using existing utility
  // This handles colon splitting correctly, including Windows drive letters (C:\path)
  const { filePath: cleanPath, functionName } = parseFileUrl(renderedFilePath);

  // In assertion contexts, always preserve Python/JS file references
  // This prevents premature dereferencing of assertion files that should be
  // handled by the assertion system, not the generic config loader
  if (context === 'assertion' && (cleanPath.endsWith('.py') || isJavascriptFile(cleanPath))) {
    logger.debug(`Preserving Python/JS file reference in assertion context: ${renderedFilePath}`);
    return renderedFilePath;
  }

  // In vars contexts, preserve all file:// references for test case expansion
  // This prevents premature file loading - JS/Python files should be executed at runtime
  // by renderPrompt in evaluatorHelpers.ts, and glob patterns should be expanded by
  // generateVarCombinations in evaluator.ts
  if (context === 'vars') {
    logger.debug(`Preserving file reference in vars context: ${renderedFilePath}`);
    return renderedFilePath;
  }

  // For Python/JS files with function names, return the original string unchanged
  // to allow the assertion system to handle function loading at execution time.
  // This prevents premature file existence checks that would fail for function references.
  if (functionName && (cleanPath.endsWith('.py') || isJavascriptFile(cleanPath))) {
    return renderedFilePath;
  }

  // Named scripts returned above. For other files a colon belongs to the path.
  const pathToUse = functionName ? renderedFilePath.slice('file://'.length) : cleanPath;

  const basePath = path.resolve(cliState.basePath || '');
  const resolvedPath = path.resolve(basePath, pathToUse);

  if (!fs.existsSync(resolvedPath) && hasMagic(pathToUse, { windowsPathsNoEscape: true })) {
    return readExternalGlob(basePath, resolvedPath);
  }

  let contents: string;
  try {
    contents = fs.readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`File does not exist: ${resolvedPath}`);
    }
    throw new Error(`Failed to read file ${resolvedPath}: ${error}`);
  }
  try {
    return parseExternalFileContents(contents, resolvedPath);
  } catch (error) {
    if (resolvedPath.endsWith('.json')) {
      throw new Error(`Failed to parse JSON file ${resolvedPath}: ${error}`);
    }
    if (resolvedPath.endsWith('.yaml') || resolvedPath.endsWith('.yml')) {
      throw new Error(`Failed to parse YAML file ${resolvedPath}: ${error}`);
    }
    throw error;
  }
}

/**
 * Resolves a relative file path with respect to a base path, handling cloud configuration appropriately.
 * When using a cloud configuration, the current working directory is always used instead of the context's base path.
 *
 * @param filePath - The relative or absolute file path to resolve.
 * @param isCloudConfig - Whether this is a cloud configuration.
 * @returns The resolved absolute file path.
 */
export function getResolvedRelativePath(filePath: string, isCloudConfig?: boolean): string {
  // If it's already an absolute path, or not a cloud config, return it as is
  if (path.isAbsolute(filePath) || !isCloudConfig) {
    return filePath;
  }

  // Join the basePath and filePath to get the resolved path
  return path.join(process.cwd(), filePath);
}

/**
 * Recursively loads external file references from a configuration object.
 *
 * @param config - The configuration object to process
 * @param context - Optional context to control file loading behavior
 * @param basePath - Optional file resolution scope; inherits the caller scope when omitted
 * @returns The configuration with external file references resolved
 */
export function maybeLoadConfigFromExternalFile(
  config: any,
  context?: 'assertion' | 'general' | 'vars',
  basePath?: string,
): any {
  if (basePath !== undefined) {
    return cliState.withBasePath(basePath, () => maybeLoadConfigFromExternalFile(config, context));
  }
  if (Array.isArray(config)) {
    return config.map((item) => maybeLoadConfigFromExternalFile(item, context));
  }
  if (typeof config === 'object' && config !== null) {
    const result: Record<string, any> = {};
    for (const key of Object.keys(config)) {
      // Detect assertion contexts: if we have a sibling 'type' key with 'python' or 'javascript'
      // and current key is 'value', switch to assertion context
      const isAssertionValue =
        key === 'value' &&
        'type' in config &&
        typeof config.type === 'string' &&
        (config.type === 'python' || config.type === 'javascript');

      // Detect vars contexts: if we're processing a 'vars' key, switch to vars context
      // This preserves file:// glob patterns for test case expansion
      const isVarsField = key === 'vars';

      const childContext = isAssertionValue ? 'assertion' : isVarsField ? 'vars' : context;
      const value = processConfigField(config, key, config[key], (child) =>
        maybeLoadConfigFromExternalFile(child, childContext),
      );

      if (key === '__proto__') {
        Object.defineProperty(result, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        result[key] = value;
      }
    }
    return result;
  }
  return maybeLoadFromExternalFile(config, context);
}

/**
 * Parses a file path or glob pattern to extract function names and file extensions.
 * Function names can be specified in the filename like this:
 * prompt.py:myFunction or prompts.js:myFunction.
 * @param basePath - The base path for file resolution.
 * @param promptPath - The path or glob pattern.
 * @param labelBasePath - Optional base for the path displayed in prompt labels.
 * @returns Parsed details including function name, file extension, and directory status.
 */
export function parsePathOrGlob(basePath: string, promptPath: string, labelBasePath?: string) {
  const sourcePath = localFilePath(promptPath);
  const resolved = path.resolve(basePath, sourcePath);
  const { filePath: filename, functionName } = parsePromptScriptPath(
    relativeFilePath(basePath, resolved),
  );
  // Across Windows drives, path.relative returns the absolute target.
  const filePath = safeJoin(basePath, filename);

  // verify that filename without function exists
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch (err) {
    if (getEnvBool('PROMPTFOO_STRICT_FILES')) {
      throw err;
    }
  }

  // A concrete file, including a glob match, can itself contain glob syntax.
  const isPathPattern =
    !stats?.isFile() &&
    (stats?.isDirectory() || hasMagic(sourcePath) || hasMagic(resolved.replace(/\\/g, '/')));
  return {
    extension: isPathPattern ? undefined : path.extname(filename),
    filePath,
    ...(labelBasePath !== undefined && { labelPath: safeJoin(labelBasePath, filename) }),
    functionName,
    isPathPattern,
  };
}

export function readOutput(outputPath: string): OutputFile {
  const ext = path.parse(outputPath).ext.slice(1);

  switch (ext.toLowerCase()) {
    case 'json': {
      const contents = fs.readFileSync(outputPath, 'utf-8');
      return parseExternalFileContents(contents, outputPath.toLowerCase()) as OutputFile;
    }
    default:
      throw new Error(`Unsupported output file format: ${ext} currently only supports json`);
  }
}

/**
 * Load custom Nunjucks filters from external files.
 * Note: If a glob pattern matches multiple files, only the last file's export is used.
 * Each filter name should typically resolve to a single file.
 */
export async function readFilters(
  filters: Record<string, string>,
  basePath: string = '',
): Promise<NunjucksFilterMap> {
  const ret: NunjucksFilterMap = {};
  for (const [name, filterPath] of Object.entries(filters)) {
    const globPath = path.join(basePath, filterPath);
    const filePaths = globSync(globPath, {
      windowsPathsNoEscape: true,
    });
    for (const filePath of filePaths) {
      const finalPath = path.resolve(filePath);
      ret[name] = await importModule(finalPath);
    }
  }
  return ret;
}

/**
 * Loads configuration from an external file with variable rendering.
 * This is a convenience wrapper that combines renderVarsInObject and maybeLoadFromExternalFile.
 *
 * Use this for simple config fields that:
 * - Need variable rendering ({{ vars.x }}, {{ env.X }})
 * - May reference external files (file://path.json)
 * - Don't have nested file references that need loading
 *
 * For fields with nested file references (like response_format.schema),
 * use maybeLoadResponseFormatFromExternalFile instead.
 *
 * @param config - The configuration to process
 * @param vars - Variables for template rendering
 * @returns The processed configuration with variables rendered and files loaded
 */
export function maybeLoadFromExternalFileWithVars(
  config: any,
  vars?: Record<string, VarValue>,
): any {
  const rendered = renderVarsInObject(config, vars);
  return maybeLoadFromExternalFile(rendered);
}

/**
 * Loads response_format configuration from an external file with variable rendering.
 *
 * This function handles the special case where response_format may contain:
 * 1. A top-level file reference (file://format.json)
 * 2. A nested schema reference for json_schema type (schema: file://schema.json)
 *
 * Both levels need variable rendering and file loading.
 *
 * @param responseFormat - The response_format configuration
 * @param vars - Variables for template rendering
 * @returns The processed response_format with all files loaded
 */
export function maybeLoadResponseFormatFromExternalFile(
  responseFormat: any,
  vars?: Record<string, VarValue>,
): any {
  if (responseFormat === undefined || responseFormat === null) {
    return responseFormat;
  }

  // First, render variables and load the outer response_format
  const rendered = renderVarsInObject(responseFormat, vars);
  const loaded = maybeLoadFromExternalFile(rendered);

  if (!loaded || typeof loaded !== 'object') {
    return loaded;
  }

  // For json_schema type, check if the nested schema is a file reference
  if (loaded.type === 'json_schema') {
    const nestedSchema = loaded.schema || loaded.json_schema?.schema;

    if (nestedSchema) {
      // Render and load the nested schema
      const loadedSchema = maybeLoadFromExternalFile(renderVarsInObject(nestedSchema, vars));

      // Return with the loaded schema in place
      if (loaded.schema !== undefined) {
        return { ...loaded, schema: loadedSchema };
      } else if (loaded.json_schema?.schema !== undefined) {
        return {
          ...loaded,
          json_schema: { ...loaded.json_schema, schema: loadedSchema },
        };
      }
    }
  }

  return loaded;
}

/**
 * Renders variables in a tools object and loads from external file if applicable.
 * This function combines renderVarsInObject and maybeLoadFromExternalFile into a single step
 * specifically for handling tools configurations.
 *
 * Supports loading from JSON, YAML, Python, and JavaScript files.
 *
 * @param tools - The tools configuration object or array to process.
 * @param vars - Variables to use for rendering.
 * @param abortSignal - Prevents starting executable tool functions after cancellation.
 * @param options - Controls additional file-path rendering after the supplied vars are rendered.
 * @returns The processed tools configuration with variables rendered and content loaded from files if needed.
 * @throws {Error} If the loaded tools are in an invalid format
 */
export async function maybeLoadToolsFromExternalFile(
  tools: any,
  vars?: Record<string, VarValue>,
  abortSignal?: AbortSignal,
  options?: ExternalFileLoadOptions,
): Promise<any> {
  abortSignal?.throwIfAborted();
  const rendered = renderVarsInObject(tools, vars);

  // Check if this is a Python/JS file reference with function name
  // These need special handling to execute the function and get the result
  if (typeof rendered === 'string' && rendered.startsWith('file://')) {
    const { filePath, functionName } = parseFileUrl(rendered);

    if (functionName && (filePath.endsWith('.py') || isJavascriptFile(filePath))) {
      // Execute the function to get tool definitions
      const fileType = filePath.endsWith('.py') ? 'Python' : 'JavaScript';
      logger.debug(
        `[maybeLoadToolsFromExternalFile] Loading tools from ${fileType} file: ${filePath}:${functionName}`,
      );

      try {
        let toolDefinitions: any;

        if (filePath.endsWith('.py')) {
          // Resolve Python path relative to config base directory (same as JavaScript)
          const absPath = safeResolve(cliState.basePath || process.cwd(), filePath);
          logger.debug(`[maybeLoadToolsFromExternalFile] Resolved Python path: ${absPath}`);
          toolDefinitions = await runPython(absPath, functionName, [], { abortSignal });
        } else {
          // Use safeResolve for security (prevents path traversal)
          const absPath = safeResolve(cliState.basePath || process.cwd(), filePath);
          logger.debug(`[maybeLoadToolsFromExternalFile] Resolved JavaScript path: ${absPath}`);

          const module = await importModule(absPath);
          abortSignal?.throwIfAborted();
          const fn = module[functionName] || module.default?.[functionName];

          if (typeof fn !== 'function') {
            const availableExports = Object.keys(module).filter((k) => k !== 'default');
            const basePath = cliState.basePath || process.cwd();
            throw new Error(
              `Function "${functionName}" not found in ${filePath}. ` +
                `Available exports: ${availableExports.length > 0 ? availableExports.join(', ') : '(none)'}\n` +
                `Resolved from: ${basePath}`,
            );
          }

          // Call the function - handle both sync and async functions
          toolDefinitions = await Promise.resolve(fn());
        }

        // Validate the result - must be array or object, not primitive
        if (
          !toolDefinitions ||
          typeof toolDefinitions === 'string' ||
          typeof toolDefinitions === 'number' ||
          typeof toolDefinitions === 'boolean'
        ) {
          throw new Error(
            `Function "${functionName}" must return an array or object of tool definitions, ` +
              `but returned: ${toolDefinitions === null ? 'null' : typeof toolDefinitions}`,
          );
        }

        logger.debug(
          `[maybeLoadToolsFromExternalFile] Successfully loaded ${Array.isArray(toolDefinitions) ? toolDefinitions.length : 'object'} tools`,
        );
        return toolDefinitions;
      } catch (err) {
        if (abortSignal?.aborted && err === abortSignal.reason) {
          throw err;
        }
        const errorMessage = err instanceof Error ? err.message : String(err);
        const basePath = cliState.basePath || process.cwd();
        throw new Error(
          `Failed to load tools from ${rendered}:\n${errorMessage}\n\n` +
            `Make sure the function "${functionName}" exists and returns a valid tool definition array.\n` +
            `Resolved from: ${basePath}`,
        );
      }
    }

    // Python/JS file without function name - provide helpful error
    if (filePath.endsWith('.py') || isJavascriptFile(filePath)) {
      const ext = filePath.endsWith('.py') ? 'Python' : 'JavaScript';
      const basePath = cliState.basePath || process.cwd();
      throw new Error(
        `Cannot load tools from ${rendered}\n` +
          `${ext} files require a function name. Use this format:\n` +
          `  tools: file://${filePath}:get_tools\n\n` +
          `Your ${ext} file should export a function that returns tool definitions:\n` +
          (filePath.endsWith('.py')
            ? `  def get_tools():\n      return [{"type": "function", "function": {...}}]`
            : `  module.exports.get_tools = () => [{ type: "function", function: {...} }];`) +
          `\n\nResolved from: ${basePath}`,
      );
    }
  }

  // Array entries are already rendered; only load their file references.
  if (Array.isArray(rendered)) {
    const results = await Promise.all(
      rendered.map((item) => maybeLoadToolsFromExternalFile(item, undefined, abortSignal, options)),
    );
    // Flatten if all items are arrays (common case: multiple file:// references)
    if (results.every((r) => Array.isArray(r))) {
      return results.flat();
    }
    return results;
  }

  // If tools is already an object (not a file reference), return it as-is
  if (typeof rendered !== 'string') {
    return rendered;
  }

  // Standard loading for JSON/YAML files
  const loaded = maybeLoadFromExternalFile(rendered, undefined, options);

  // Validate the loaded result - tools must be an array or object, not a string
  if (loaded !== undefined && loaded !== null && typeof loaded === 'string') {
    // Unresolved file:// reference
    if (loaded.startsWith('file://')) {
      throw new Error(
        `Failed to load tools from ${loaded}\n` +
          `Ensure the file exists and contains valid JSON or YAML tool definitions.`,
      );
    }

    // Raw file content loaded (e.g., Python code read as text without function name)
    if (loaded.includes('def ') || loaded.includes('import ')) {
      throw new Error(
        `Invalid tools configuration: file appears to contain Python code.\n` +
          `Python files require a function name. Use this format:\n` +
          `  tools: file://tools.py:get_tools`,
      );
    }

    // Some other invalid string content
    throw new Error(
      `Invalid tools configuration: expected an array or object, but got a string.\n` +
        `If using file://, ensure the file contains valid JSON or YAML tool definitions.`,
    );
  }

  return loaded;
}
