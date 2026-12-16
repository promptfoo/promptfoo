import * as fs from 'fs';
import { access } from 'fs/promises';
import * as path from 'path';

import { parse as csvParse } from 'csv-parse/sync';
import { escape as escapeGlob, globSync, hasMagic } from 'glob/raw';
import nunjucks from 'nunjucks';
import cliState from '../cliState';
import {
  getEnvBool,
  getEnvOverrides,
  getProcessEnv,
  isTemplateProcessEnvDisabled,
} from '../envars';
import { importModule } from '../esm';
import logger from '../logger';
import { runPython } from '../python/pythonUtils';
import { isJavascriptFile, isScriptFilePath, parseFileUrl } from './fileExtensions';
import { localFilePath, parsePromptScriptPath } from './functions/loadFunction';
import { relativeFilePath, safeJoin, safeResolve } from './pathUtils';
import { renderVarsInObject } from './render';
import { loadYaml } from './yamlLoad';

import type { NunjucksFilterMap, OutputFile, VarValue } from '../types';

type FileLoadContext = 'assertion' | 'assertion-item' | 'general' | 'test-config' | 'vars';

export { localFilePath };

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

interface ExternalFileLoadOptions {
  /** The caller already rendered the path; do not evaluate templates introduced by its values. */
  skipPathRendering?: boolean;
}

/**
 * Resolve a literal path to an existing file, preferring a lowercase script
 * extension when the authored extension has different casing. This mirrors
 * `normalizeModuleExtension` in `src/esm.ts`, which is applied later when
 * importing modules.
 */
function resolveExistingModulePath(resolvedPath: string): string {
  if (fs.existsSync(resolvedPath)) {
    return resolvedPath;
  }
  const extension = path.extname(resolvedPath);
  const normalizedExtension = extension.toLowerCase();
  if (extension === normalizedExtension || !/^\.[cm]?[jt]s$/.test(normalizedExtension)) {
    return resolvedPath;
  }
  const normalizedPath = `${resolvedPath.slice(0, -extension.length)}${normalizedExtension}`;
  return fs.existsSync(normalizedPath) ? normalizedPath : resolvedPath;
}

/**
 * Loads content from an external file if the input is a file path, otherwise
 * returns the input as-is. Supports Nunjucks templating for file paths.
 *
 * @param filePath - The input to process. Can be a file path string starting with "file://",
 * an array of file paths, or any other type of data.
 * @param context - Optional context to control file loading behavior. 'assertion' context
 * preserves script file references (JS/TS, Python, Ruby) instead of loading their content.
 * @param options - Controls whether already-rendered file paths are preserved literally.
 * @returns The loaded content if the input was a file path, otherwise the original input.
 * For JSON and YAML files, the content is parsed into an object.
 * For other file types, the raw file content is returned as a string.
 *
 * @throws {Error} If the specified file does not exist.
 */
export function maybeLoadFromExternalFile(
  filePath: string | object | Function | undefined | null,
  context?: FileLoadContext,
  options?: ExternalFileLoadOptions,
) {
  if (Array.isArray(filePath)) {
    return filePath.map((path) => {
      const content: any = maybeLoadFromExternalFile(path, context, options);
      return content;
    });
  }

  if (typeof filePath !== 'string') {
    return filePath;
  }
  if (!filePath.startsWith('file://')) {
    return filePath;
  }

  // Render the file path using Nunjucks
  const renderedFilePath =
    options?.skipPathRendering || getEnvBool('PROMPTFOO_DISABLE_TEMPLATING')
      ? filePath
      : getNunjucksEngineForFilePath().renderString(filePath, {});

  const basePathAbs = path.resolve(cliState.basePath || '');
  const allowRubySelector = context === 'assertion' || renderedFilePath.includes('.rb:');
  let parsed = parseFileUrl(
    renderedFilePath,
    allowRubySelector
      ? (candidate) => fs.existsSync(path.resolve(basePathAbs, candidate))
      : undefined,
    { allowRubySelector },
  );
  // A `.rb:` selector like report.rb:Summary.* can look like a data glob, and
  // a suffix like expected.mjs:results:*.json can contain glob magic. Treat
  // those as globs, but keep named exports whose final-colon candidate is a
  // script or whose glob-like suffix is not a data pattern (e.g.
  // checks.mjs:grade:valid?).
  const rawPath = renderedFilePath.slice('file://'.length);
  const isRubyReference = renderedFilePath.includes('.rb:');
  const parsedPathHasMagic = hasMagic(parsed.filePath, { windowsPathsNoEscape: true });
  const parsedFunctionHasMagic =
    parsed.functionName !== undefined &&
    hasMagic(parsed.functionName, { windowsPathsNoEscape: true });
  const rawLastColon = rawPath.lastIndexOf(':');
  const rawLastCandidateIsScript =
    rawLastColon > 1 && isScriptFilePath(rawPath.slice(0, rawLastColon));
  const rawSuffix = rawLastColon > 1 ? rawPath.slice(rawLastColon + 1) : rawPath;
  const rawSuffixDot = rawSuffix.lastIndexOf('.');
  const rawSuffixLooksLikeDataGlob =
    rawSuffixDot > 0 &&
    rawSuffixDot < rawSuffix.length - 1 &&
    hasMagic(rawSuffix.slice(0, rawSuffixDot), { windowsPathsNoEscape: true });
  if (
    parsed.functionName &&
    ((isRubyReference && (parsedPathHasMagic || parsedFunctionHasMagic)) ||
      (!isRubyReference && parsedFunctionHasMagic && !rawLastCandidateIsScript))
  ) {
    const rawResolved = path.resolve(basePathAbs, rawPath);
    const rawPattern = path.resolve(
      escapeGlob(basePathAbs, { windowsPathsNoEscape: true }),
      path.relative(basePathAbs, rawResolved),
    );
    if (
      !fs.existsSync(rawResolved) &&
      (parsedPathHasMagic
        ? !fs.existsSync(path.resolve(basePathAbs, parsed.filePath))
        : globSync(rawPattern, { windowsPathsNoEscape: true }).length > 0 ||
          (!isRubyReference && rawSuffixLooksLikeDataGlob))
    ) {
      parsed = { filePath: rawPath };
    }
  }
  const { filePath: cleanPath, functionName } = parsed;

  // In vars contexts, preserve all file:// references for test case expansion
  // This prevents premature file loading - JS/Python files should be executed at runtime
  // by renderPrompt in evaluatorHelpers.ts, and glob patterns should be expanded by
  // generateVarCombinations in evaluator.ts
  if (context === 'vars') {
    logger.debug(`Preserving file reference in vars context: ${renderedFilePath}`);
    return renderedFilePath;
  }

  if (functionName && isScriptFilePath(cleanPath)) {
    return renderedFilePath;
  }

  // Named scripts returned above. For other files a colon belongs to the path.
  const pathToUse = functionName ? renderedFilePath.slice('file://'.length) : cleanPath;
  const resolvedPath = path.resolve(cliState.basePath || '', pathToUse);
  const existingModulePath = resolveExistingModulePath(resolvedPath);
  const isGlob =
    hasMagic(pathToUse, { windowsPathsNoEscape: true }) &&
    existingModulePath === resolvedPath &&
    !fs.existsSync(resolvedPath);

  // Wildcards supply assertion data. An existing literal file such as "[expected].js"
  // is a single script, even though the name contains glob characters.
  if (context === 'assertion' && !isGlob && isScriptFilePath(cleanPath)) {
    return renderedFilePath;
  }

  if (isGlob) {
    // Use globSync to expand the pattern
    const basePath = path.resolve(cliState.basePath || '');
    const pattern = path.resolve(
      escapeGlob(basePath, { windowsPathsNoEscape: true }),
      path.relative(basePath, resolvedPath),
    );
    const matchedFiles = globSync(pattern, {
      windowsPathsNoEscape: true,
    });

    if (matchedFiles.length === 0) {
      throw new Error(`No files found matching pattern: ${resolvedPath}`);
    }

    // Load all matched files and combine their contents
    const allContents: any[] = [];
    for (const matchedFile of matchedFiles) {
      let contents: string;
      try {
        contents = fs.readFileSync(matchedFile, 'utf8');
      } catch (error) {
        // File may have been deleted between glob and read (race condition)
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          logger.debug(`File disappeared during glob expansion: ${matchedFile}`);
          continue;
        }
        throw error;
      }
      const parsed = parseExternalFileContents(contents, matchedFile);
      if (
        (matchedFile.endsWith('.yaml') || matchedFile.endsWith('.yml')) &&
        (parsed === null || parsed === undefined)
      ) {
        continue; // Empty YAML contributes no glob rows.
      }
      if (Array.isArray(parsed)) {
        allContents.push(...parsed);
      } else {
        allContents.push(parsed);
      }
    }

    return allContents;
  }

  // Original single file logic
  const finalPath = existingModulePath;

  let contents: string;
  try {
    contents = fs.readFileSync(finalPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`File does not exist: ${finalPath}`);
    }
    throw new Error(`Failed to read file ${finalPath}: ${error}`);
  }
  try {
    return parseExternalFileContents(contents, finalPath);
  } catch (error) {
    if (finalPath.endsWith('.json')) {
      throw new Error(`Failed to parse JSON file ${finalPath}: ${error}`);
    }
    if (finalPath.endsWith('.yaml') || finalPath.endsWith('.yml')) {
      throw new Error(`Failed to parse YAML file ${finalPath}: ${error}`);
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

function getChildContext(
  key: string,
  config: Record<string, any>,
  context: FileLoadContext | undefined,
): FileLoadContext | undefined {
  if (key === 'assert') {
    return context === 'test-config' || context === 'assertion-item' ? 'assertion-item' : context;
  }
  if (key === 'vars') {
    return 'vars';
  }
  if (context === 'assertion-item') {
    const isComparisonAssertion =
      typeof config.type === 'string' &&
      (config.type === 'human' || config.type === 'max-score' || config.type.startsWith('select-'));
    return key === 'value' && typeof config[key] === 'string' && !isComparisonAssertion
      ? 'assertion'
      : 'general';
  }
  if (context === 'test-config') {
    return key === 'tests' ? 'test-config' : 'general';
  }
  const isAssertionValue =
    context === undefined &&
    key === 'value' &&
    (config.type === 'python' || config.type === 'javascript');
  return isAssertionValue ? 'assertion' : context;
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
  context?: FileLoadContext,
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
      const childContext = getChildContext(key, config, context);
      const value = maybeLoadConfigFromExternalFile(config[key], childContext);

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
