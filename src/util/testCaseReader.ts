import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import { parse as parsePath } from 'path';

import $RefParser from '@apidevtools/json-schema-ref-parser';
import { parse as parseCsv } from 'csv-parse/sync';
import dedent from 'dedent';
import { escape as escapeGlob, globSync, hasMagic } from 'glob/raw';
import cliState from '../cliState';
import { testCaseFromCsvRow } from '../csv';
import { getEnvBool, getEnvString } from '../envars';
import { importModule } from '../esm';
import {
  collectVarReferences,
  expandsVarArrays,
  isImportedReference,
  isVarAlternatives,
  mapVarFileReferences,
  protectSavedVars,
  referenceHash,
} from '../evaluator/varFileReferences';
import { fetchCsvFromGoogleSheet } from '../googleSheets';
import { fetchHuggingFaceDataset } from '../integrations/huggingfaceDatasets';
import logger from '../logger';
import { fetchCsvFromSharepoint } from '../microsoftSharepoint';
import { loadApiProvider } from '../providers/index';
import { runPython } from '../python/pythonUtils';
import telemetry from '../telemetry';
import { isApiProvider } from '../types/providers';
import { parseAzureBlobUri, readAzureBlobText, sanitizeAzureBlobUriForError } from './azureBlob';
import { maybeLoadConfigFromExternalFile, maybeLoadFromExternalFile, nestedTextPath } from './file';
import { isJavascriptFile } from './fileExtensions';
import { renderEnvOnlyInObject } from './render';
import { collectConfigTests } from './sanitizer';
import { getExcelWorkbookPath, parseXlsxFile } from './xlsx';
import { loadYaml } from './yamlLoad';

import type {
  CsvRow,
  EnvOverrides,
  EvalRuntimeOptions,
  ProviderOptions,
  TestCase,
  TestCaseWithVarsFile,
  TestSuiteConfig,
  UnifiedConfig,
} from '../types/index';

type StandaloneTestsFileMetadata = {
  resolvedVarsPath: string;
  pathWithoutFunction: string;
  maybeFunctionName: string | undefined;
  fileExtension: string;
};

type AzureBlobTestFileExtension = 'csv' | 'json' | 'jsonl' | 'yaml' | 'yml';

const SHA256_BLOB_SUFFIX = /\.[a-f0-9]{64}$/i;

// Saved remote rows must stay data when a config is serialized and replayed.
function preserveRemoteTests(tests: TestCase[]): TestCase[] {
  return tests.map((test) => {
    validateTestCase(test);
    return {
      ...test,
      metadata: {
        ...test.metadata,
        __promptfoo: { ...test.metadata?.__promptfoo, remote: true },
      },
    };
  });
}

function isRemoteTestCase(test: TestCaseWithVarsFile): boolean {
  return test.metadata?.__promptfoo?.remote === true;
}

// Keep the eager config loader's callback and glob rules when visiting
// individual fields relative to their declaring vars file.
function fileFieldContext(parent: object, key: string): 'assertion' | 'vars' | undefined {
  if (
    key === 'value' &&
    'type' in parent &&
    (parent.type === 'javascript' || parent.type === 'python')
  ) {
    return 'assertion';
  }
  return key === 'vars' ? 'vars' : undefined;
}

export async function readTestFiles(
  pathOrGlobs: string | string[],
  basePath: string = cliState.basePath || '',
  imports?: { hashes?: Set<string> },
  expandsArrays = expandsVarArrays({}, cliState.config?.defaultTest),
): Promise<Record<string, string | string[] | object>> {
  if (typeof pathOrGlobs === 'string') {
    pathOrGlobs = [pathOrGlobs];
  }

  function rememberImported(data: unknown) {
    if (imports) {
      // Encoded data can reveal references only after a transform.
      imports.hashes ??= new Set();
      for (const ref of collectVarReferences(data)) {
        imports.hashes.add(referenceHash(ref));
      }
    }
    return data;
  }

  // Resolve only the final declaration of each variable. Overridden imports
  // must not block a surviving loader that happens to use the same URI.
  const sources = new Map<
    string,
    {
      value: unknown;
      directory: string;
      imported: boolean;
      field: ReturnType<typeof fileFieldContext>;
    }
  >();
  for (const pattern of pathOrGlobs) {
    const paths = globSync(path.resolve(basePath, pattern), { windowsPathsNoEscape: true });
    for (const file of paths) {
      const raw = loadYaml(await fsPromises.readFile(file, 'utf-8'));
      const imported = typeof raw === 'string' && raw.startsWith('file://');
      const data = typeof raw === 'string' ? maybeLoadConfigFromExternalFile(raw) : raw;
      const directory = path.dirname(file);
      for (const [key, value] of Object.entries(data ?? {})) {
        const field = fileFieldContext(Object(data), key);
        sources.set(key, { value, directory, imported, field });
      }
    }
  }

  const ret: Record<string, string | string[] | object> = {};
  const runtime: (EvalRuntimeOptions & { webVars?: boolean }) | undefined =
    cliState.config?.evaluateOptions;
  for (const [key, { value, directory, imported, field }] of sources) {
    const scalarDepth = expandsArrays && isVarAlternatives(value) ? 1 : 0;
    const loaded = imported
      ? rememberImported(value)
      : await mapVarFileReferences(
          value,
          (reference, depth, context = field) => {
            if (depth > scalarDepth && runtime?.webVars) {
              return rememberImported(reference);
            }
            const base = depth > scalarDepth ? directory : cliState.basePath;
            return rememberImported(maybeLoadConfigFromExternalFile(reference, context, base));
          },
          value,
          fileFieldContext,
        );
    Object.defineProperty(ret, key, {
      value: loaded,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return ret;
}

/**
 * Reads test cases from a file in various formats (CSV, JSON, YAML, Python, JavaScript) and returns them as TestCase objects.
 *
 * Supports multiple input sources:
 * - Hugging Face datasets (huggingface://datasets/...)
 * - Azure Blob Storage test sets (az://...)
 * - JavaScript/TypeScript files (.js, .ts, .mjs)
 * - Python files (.py) with optional function name
 * - Google Sheets (https://docs.google.com/spreadsheets/...)
 * - Local CSV files with configurable delimiter
 * - Local JSON files
 * - Local YAML files (.yaml, .yml)
 *
 * For file-based inputs, each row/entry is converted into a TestCase object with an auto-generated description
 * if none is provided.
 *
 * @param varsPath - Path or URL to the file containing test cases. Can include protocol prefixes for special handlers.
 * @param basePath - Optional base path for resolving relative file paths. Defaults to empty string.
 * @returns Promise resolving to an array of TestCase objects parsed from the input source.
 * @throws Error if Python test function returns non-array result
 */
export async function readStandaloneTestsFile(
  varsPath: string,
  basePath: string = cliState.basePath || '',
  config?: Record<string, any>,
): Promise<TestCase[]> {
  varsPath = renderEnvOnlyInObject(varsPath);
  const finalConfig = config ? maybeLoadConfigFromExternalFile(config) : config;

  if (varsPath.startsWith('huggingface://datasets/')) {
    telemetry.record('feature_used', {
      feature: 'huggingface dataset',
    });
    return preserveRemoteTests(await fetchHuggingFaceDataset(varsPath));
  }

  if (varsPath.startsWith('az://')) {
    return preserveRemoteTests(await readAzureBlobStandaloneTestsFile(varsPath));
  }

  let rows: CsvRow[];
  if (varsPath.startsWith('https://docs.google.com/spreadsheets/')) {
    telemetry.record('feature_used', {
      feature: 'csv tests file - google sheet',
    });
    rows = await fetchCsvFromGoogleSheet(varsPath);
  } else if (/https:\/\/[^/]+\.sharepoint\.com\//i.test(varsPath)) {
    telemetry.record('feature_used', {
      feature: 'csv tests file - sharepoint',
    });
    rows = await fetchCsvFromSharepoint(varsPath);
  } else {
    return readLocalStandaloneTestsFile(varsPath, basePath, finalConfig);
  }

  return preserveRemoteTests(csvRowsToTestCases(rows));
}

async function readAzureBlobStandaloneTestsFile(varsPath: string): Promise<TestCase[]> {
  const fileExtension = getAzureBlobTestFileExtension(varsPath);
  if (!fileExtension) {
    throw new Error(
      'Unsupported Azure Blob Storage test file type. Supported formats: CSV, JSON, JSONL, YAML, and YML.',
    );
  }

  const fileContent = await readAzureBlobText(varsPath);
  if (fileExtension === 'csv') {
    telemetry.record('feature_used', {
      feature: 'csv tests file - azure blob',
    });
    return csvRowsToTestCases(parseCsvRows(fileContent));
  }
  // Use the sanitized URI in parse errors so SAS tokens never leak into logs.
  const sanitizedVarsPath = sanitizeAzureBlobUriForError(varsPath);
  if (fileExtension === 'json') {
    telemetry.record('feature_used', {
      feature: 'json tests file - azure blob',
    });
    return parseJsonTestCases(fileContent, sanitizedVarsPath);
  }
  if (fileExtension === 'jsonl') {
    telemetry.record('feature_used', {
      feature: 'jsonl tests file - azure blob',
    });
    return parseJsonlTestCases(fileContent, sanitizedVarsPath);
  }

  telemetry.record('feature_used', {
    feature: 'yaml tests file - azure blob',
  });
  return parseYamlTestCases(fileContent);
}

function getAzureBlobTestFileExtension(varsPath: string): AzureBlobTestFileExtension | undefined {
  const { blobName } = parseAzureBlobUri(varsPath);
  const pathWithoutBlobHash = blobName.replace(SHA256_BLOB_SUFFIX, '');
  const extension = parsePath(pathWithoutBlobHash).ext.slice(1).toLowerCase();
  if (
    extension === 'csv' ||
    extension === 'json' ||
    extension === 'jsonl' ||
    extension === 'yaml' ||
    extension === 'yml'
  ) {
    return extension;
  }
  return undefined;
}

async function readLocalStandaloneTestsFile(
  varsPath: string,
  basePath: string,
  finalConfig: Record<string, any> | undefined,
): Promise<TestCase[]> {
  const { resolvedVarsPath, pathWithoutFunction, maybeFunctionName, fileExtension } =
    getStandaloneTestsFileMetadata(varsPath, basePath);

  if (isJavascriptFile(pathWithoutFunction)) {
    telemetry.record('feature_used', {
      feature: 'js tests file',
    });
    return readJavascriptTestCases(pathWithoutFunction, maybeFunctionName, finalConfig);
  }
  if (getExcelWorkbookPath(pathWithoutFunction)) {
    telemetry.record('feature_used', {
      feature: 'xlsx tests file - local',
    });
    return csvRowsToTestCases(await parseXlsxFile(resolvedVarsPath));
  }
  if (fileExtension === 'py') {
    telemetry.record('feature_used', {
      feature: 'python tests file',
    });
    return readPythonTestCases(pathWithoutFunction, maybeFunctionName, finalConfig);
  }

  if (fileExtension === 'csv') {
    telemetry.record('feature_used', {
      feature: 'csv tests file - local',
    });
    return csvRowsToTestCases(await readLocalCsvRows(resolvedVarsPath));
  }
  if (fileExtension === 'json') {
    telemetry.record('feature_used', {
      feature: 'json tests file',
    });
    return readJsonTestCases(resolvedVarsPath);
  }
  if (fileExtension === 'jsonl') {
    telemetry.record('feature_used', {
      feature: 'jsonl tests file',
    });
    return readJsonlTestCases(resolvedVarsPath);
  }
  if (fileExtension === 'yaml' || fileExtension === 'yml') {
    telemetry.record('feature_used', {
      feature: 'yaml tests file',
    });
    const rawContent = loadYaml(await fsPromises.readFile(resolvedVarsPath, 'utf-8'));
    const rows = maybeLoadConfigFromExternalFile(rawContent) as unknown as CsvRow[];
    return csvRowsToTestCases(rows);
  }

  return [];
}

function csvRowsToTestCases(rows: CsvRow[]): TestCase[] {
  return rows.map((row, idx) => {
    const test = testCaseFromCsvRow(row);
    test.description ||= `Row #${idx + 1}`;
    return test;
  });
}

function getStandaloneTestsFileMetadata(
  varsPath: string,
  basePath: string,
): StandaloneTestsFileMetadata {
  const resolvedVarsPath = path.resolve(basePath, varsPath.replace(/^file:\/\//, ''));
  // Split on the last colon to handle Windows drive letters correctly
  const colonCount = resolvedVarsPath.split(':').length - 1;
  const lastColonIndex = resolvedVarsPath.lastIndexOf(':');

  // For Windows paths, we need to account for the drive letter colon
  const isWindowsPath = /^[A-Za-z]:/.test(resolvedVarsPath);
  const effectiveColonCount = isWindowsPath ? colonCount - 1 : colonCount;

  if (effectiveColonCount > 1) {
    throw new Error(`Too many colons. Invalid test file script path: ${varsPath}`);
  }

  const pathWithoutFunction = stripFunctionSuffix(resolvedVarsPath);
  const maybeFunctionName =
    lastColonIndex > 1 ? resolvedVarsPath.slice(lastColonIndex + 1) : undefined;

  return {
    resolvedVarsPath,
    pathWithoutFunction,
    maybeFunctionName,
    fileExtension: parsePath(pathWithoutFunction).ext.slice(1),
  };
}

function containsFunction(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === 'function' || isApiProvider(value)) {
    return true;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return false;
  }
  seen.add(value);
  return Object.values(value).some((item) => containsFunction(item, seen));
}

async function readJavascriptTestCases(
  pathWithoutFunction: string,
  maybeFunctionName: string | undefined,
  finalConfig: Record<string, any> | undefined,
): Promise<TestCase[]> {
  const mod = await importModule(pathWithoutFunction, maybeFunctionName);
  const tests = typeof mod === 'function' ? await mod(finalConfig) : mod;
  if (containsFunction(tests)) {
    logger.warn(
      `Tests from ${pathWithoutFunction} contain function values that cannot be saved for resume/retry. Use file:// references for executable test fields.`,
    );
  }
  return tests;
}

async function readPythonTestCases(
  pathWithoutFunction: string,
  maybeFunctionName: string | undefined,
  finalConfig: Record<string, any> | undefined,
): Promise<TestCase[]> {
  const args = finalConfig === undefined ? [] : [finalConfig];
  const result = await runPython(pathWithoutFunction, maybeFunctionName ?? 'generate_tests', args);
  if (!Array.isArray(result)) {
    throw new Error(`Python test function must return a list of test cases, got ${typeof result}`);
  }
  return result;
}

function parseLocalCsv(fileContent: string, delimiter: string, relaxQuotes: boolean): CsvRow[] {
  return parseCsv(fileContent, {
    columns: true,
    bom: true,
    delimiter,
    relax_quotes: relaxQuotes,
  });
}

async function readLocalCsvRows(resolvedVarsPath: string): Promise<CsvRow[]> {
  const fileContent = await fsPromises.readFile(resolvedVarsPath, 'utf-8');
  return parseCsvRows(fileContent);
}

function parseCsvRows(fileContent: string): CsvRow[] {
  const delimiter = getEnvString('PROMPTFOO_CSV_DELIMITER', ',');
  const enforceStrict = getEnvBool('PROMPTFOO_CSV_STRICT', false);

  try {
    if (enforceStrict) {
      return parseLocalCsv(fileContent, delimiter, false);
    }

    try {
      return parseLocalCsv(fileContent, delimiter, false);
    } catch {
      return parseLocalCsv(fileContent, delimiter, true);
    }
  } catch (err) {
    const e = err as { code?: string; message: string };
    if (e.code === 'CSV_INVALID_OPENING_QUOTE') {
      throw new Error(e.message);
    }
    throw e;
  }
}

async function readJsonTestCases(resolvedVarsPath: string): Promise<TestCase[]> {
  const fileContent = await fsPromises.readFile(resolvedVarsPath, 'utf-8');
  return parseJsonTestCases(fileContent, resolvedVarsPath);
}

function withDefaultDescription(testCase: TestCase, index: number): TestCase {
  return { ...testCase, description: testCase.description || `Row #${index + 1}` };
}

function parseJsonTestCases(fileContent: string, filePath: string): TestCase[] {
  let jsonData: any;
  try {
    jsonData = loadYaml(fileContent);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON test file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const testCases: TestCase[] = Array.isArray(jsonData) ? jsonData : [jsonData];
  return testCases.map(withDefaultDescription);
}

async function readJsonlTestCases(resolvedVarsPath: string): Promise<TestCase[]> {
  const fileContent = await fsPromises.readFile(resolvedVarsPath, 'utf-8');
  return parseJsonlTestCases(fileContent, resolvedVarsPath);
}

/**
 * Parse JSON, throwing a user-friendly error prefixed with `context` so the
 * raw `JSON.parse` SyntaxError is attributed to its source file.
 */
function parseJsonOrThrow(text: string, context: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${context}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Parse the non-empty lines of a JSONL file into raw test cases. */
function parseJsonlLines(fileContent: string, filePath: string): TestCase[] {
  const rows: TestCase[] = [];
  for (const [lineIndex, line] of fileContent.split('\n').entries()) {
    if (!line.trim()) {
      continue;
    }
    rows.push(
      parseJsonOrThrow(
        line,
        `Failed to parse JSONL test file ${filePath} on line ${lineIndex + 1}`,
      ) as TestCase,
    );
  }
  return rows;
}

function parseJsonlTestCases(fileContent: string, filePath: string): TestCase[] {
  return parseJsonlLines(fileContent, filePath).map(withDefaultDescription);
}

function parseYamlTestCases(fileContent: string): TestCase[] {
  const rawContent = loadYaml(fileContent);
  const testCases: TestCase[] = Array.isArray(rawContent)
    ? (rawContent as TestCase[])
    : [rawContent as TestCase];
  return testCases.map(withDefaultDescription);
}

async function loadTestWithVars(
  testCase: TestCaseWithVarsFile,
  testBasePath: string,
): Promise<TestCase> {
  const ret: TestCase = { ...testCase, vars: undefined };
  if (typeof testCase.vars === 'string' || Array.isArray(testCase.vars)) {
    const imports: { hashes?: Set<string> } = {};
    ret.vars = await readTestFiles(
      testCase.vars,
      testBasePath,
      imports,
      expandsVarArrays(ret, cliState.config?.defaultTest),
    );
    if (imports.hashes) {
      ret.metadata = {
        ...ret.metadata,
        __promptfoo: { ...ret.metadata?.__promptfoo, varsFileRefs: [...imports.hashes] },
      };
    }
  } else {
    ret.vars = testCase.vars;
  }
  return ret;
}

export async function readTest(
  test: string | TestCaseWithVarsFile,
  basePath: string = cliState.basePath || '',
  isDefaultTest: boolean = false,
  env: EnvOverrides | undefined = cliState.env,
): Promise<TestCase> {
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () => readTestWithEnv(test, basePath, isDefaultTest, env)),
  );
}

/** Read a replayable test row without constructing its provider. */
export async function readTestConfig(
  test: string | TestCaseWithVarsFile,
  basePath: string = cliState.basePath || '',
  isDefaultTest: boolean = false,
  env: EnvOverrides | undefined = cliState.env,
): Promise<TestCase> {
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () => readTestWithEnv(test, basePath, isDefaultTest, env, false)),
  );
}

function absoluteVarsFileReference(value: string, basePath: string): string {
  const reference = renderEnvOnlyInObject(value);
  const referencePath = reference.slice(7);
  // file:///C:/... is the canonical Windows form. Preserve POSIX paths.
  const localPath =
    process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(referencePath)
      ? referencePath.slice(1)
      : referencePath;
  return `file://${path.resolve(basePath, localPath)}`;
}

export { protectSavedVars };

// Old snapshots inlined vars files without recording their origin. Protect those
// references before rebasing paths or running extension hooks.
export function configForReplay(record: {
  config: Partial<UnifiedConfig>;
  runtimeOptions?: EvalRuntimeOptions;
}): Partial<UnifiedConfig> {
  const { config, runtimeOptions } = record;
  if (runtimeOptions?.nestedFileVars === true) {
    return config;
  }
  // Object references stay protected even if a hook promotes them into scalars.
  // String arrays can expand differently in each row, so disable nested loading
  // on the replay itself instead of blocking the scalar alternatives.
  const savedRows = collectConfigTests(config).filter((row): row is TestCase =>
    Boolean(row && typeof row === 'object' && 'vars' in row && typeof row.vars === 'object'),
  );
  for (const row of savedRows) {
    protectSavedVars(row, true);
  }
  // An absent marker predates inline nested loading, but separate vars files
  // already loaded their contents. Web jobs explicitly opt out of both.
  const evaluateOptions = {
    ...config.evaluateOptions,
    nestedFileVars: false,
    ...(runtimeOptions?.nestedFileVars === false && { webVars: true }),
  };
  return { ...config, evaluateOptions };
}

export async function resolveVarPaths(test: TestCase, nestedBase: string, scalarBase?: string) {
  if (
    !test.vars ||
    typeof test.vars !== 'object' ||
    Array.isArray(test.vars) ||
    isRemoteTestCase(test)
  ) {
    return;
  }
  const refs = test.metadata?.__promptfoo?.varsFileRefs;
  const imported = new Set<string>(Array.isArray(refs) ? refs : []);
  const vars = { ...test.vars };
  const expands = expandsVarArrays(test, cliState.config?.defaultTest);
  const replayOptions: EvalRuntimeOptions | undefined = cliState.config?.evaluateOptions;
  for (const [key, value] of Object.entries(vars)) {
    if (key === '_conversation') {
      continue;
    }
    const scalarDepth = expands && isVarAlternatives(value) ? 1 : 0;
    vars[key] = (await mapVarFileReferences(value, (reference, depth) => {
      const nested = depth > scalarDepth;
      if (nested && replayOptions?.nestedFileVars === false) {
        return reference;
      }
      const base = nested ? nestedBase : scalarBase;
      return base === undefined ||
        isImportedReference(reference, imported) ||
        (nested && !nestedTextPath(renderEnvOnlyInObject(reference)))
        ? reference
        : absoluteVarsFileReference(reference, base);
    })) as typeof value;
  }
  test.vars = vars;
}

async function readTestWithEnv(
  test: string | TestCaseWithVarsFile,
  basePath: string,
  isDefaultTest: boolean,
  env: EnvOverrides | undefined,
  loadProviders = true,
  // Bare vars-file references and providers in imported rows use the tests file's directory.
  sourceBasePath = basePath,
  nestedBasePath = sourceBasePath,
): Promise<TestCase> {
  if (isDefaultTest && typeof test === 'string' && test.startsWith('file://')) {
    nestedBasePath = path.dirname(absoluteVarsFileReference(test, basePath).slice(7));
    test = await maybeLoadFromExternalFile(test);
  }
  if (typeof test === 'object' && isRemoteTestCase(test)) {
    return test as TestCase;
  }
  let testCase: TestCase;
  let effectiveBasePath = sourceBasePath;

  if (typeof test === 'string') {
    const testFilePath = path.resolve(sourceBasePath, test);
    effectiveBasePath = path.dirname(testFilePath);
    const rawContent = loadYaml(await fsPromises.readFile(testFilePath, 'utf-8'));
    const rawTestCase = maybeLoadConfigFromExternalFile(rawContent) as TestCaseWithVarsFile;
    testCase = await loadTestWithVars(rawTestCase, effectiveBasePath);
  } else {
    testCase = await loadTestWithVars(test, sourceBasePath);
  }

  await resolveVarPaths(
    testCase,
    typeof test === 'string' ? effectiveBasePath : nestedBasePath,
    loadProviders ? undefined : basePath,
  );

  const providerId =
    typeof testCase.provider === 'string' ? testCase.provider : testCase.provider?.id;
  // Provider construction is deferred until after parsing. Keep the source directory
  // in replayable rows without rewriting bare provider IDs.
  if (
    effectiveBasePath !== basePath &&
    typeof providerId === 'string' &&
    !isApiProvider(testCase.provider)
  ) {
    testCase.metadata = {
      ...testCase.metadata,
      __promptfoo: {
        ...testCase.metadata?.__promptfoo,
        providerBasePath: path.resolve(effectiveBasePath),
      },
    };
  }
  if (typeof testCase.metadata?.__promptfoo?.providerBasePath === 'string') {
    effectiveBasePath = testCase.metadata.__promptfoo.providerBasePath;
  }

  if (!loadProviders) {
    if (typeof testCase.provider === 'string' && testCase.provider.startsWith('file://')) {
      testCase.provider = absoluteVarsFileReference(testCase.provider, effectiveBasePath);
    } else if (
      typeof testCase.provider === 'object' &&
      typeof testCase.provider.id === 'string' &&
      testCase.provider.id.startsWith('file://')
    ) {
      testCase.provider = {
        ...testCase.provider,
        id: absoluteVarsFileReference(testCase.provider.id, effectiveBasePath),
      };
    }
  }

  if (loadProviders && testCase.provider && typeof testCase.provider !== 'function') {
    // Inherit the suite environment without turning it into an explicit override
    // of defaults in a provider file. Resolve paths relative to the test case.
    const provider = testCase.provider;
    if (typeof provider === 'string') {
      testCase.provider = await cliState.withEnv(env, () =>
        loadApiProvider(provider, { basePath: effectiveBasePath }),
      );
    } else if (typeof provider.id === 'string') {
      const providerPath = provider.id;
      testCase.provider = await cliState.withEnv(env, () =>
        loadApiProvider(providerPath, {
          options: provider as ProviderOptions,
          basePath: effectiveBasePath,
        }),
      );
    }
  }

  if (!isDefaultTest) {
    validateTestCase(testCase);
  }
  return testCase;
}

function validateTestCase(testCase: TestCase): void {
  const isDescriptionOnly =
    testCase.description &&
    Object.entries(testCase).every(([key, value]) => key === 'description' || value === undefined);

  if (
    !testCase.assert &&
    !testCase.vars &&
    !testCase.options &&
    !testCase.metadata &&
    !testCase.provider &&
    !testCase.providerOutput &&
    !isDescriptionOnly &&
    typeof testCase.threshold !== 'number'
  ) {
    throw new Error(
      `Test case must contain assert, vars, options, metadata, provider, providerOutput, threshold, or only a description.\n\nInstead got:\n${JSON.stringify(
        testCase,
        null,
        2,
      )}`,
    );
  }
}

/**
 * Loads test cases from a glob pattern, supporting various file formats and sources.
 * @param loadTestsGlob - The glob pattern or URL to load tests from
 * @param basePath - Base path for resolving relative paths
 * @returns Promise resolving to an array of TestCase objects
 * @throws Error when a literal local path does not exist.
 */
export async function loadTestsFromGlob(
  loadTestsGlob: string,
  basePath: string = cliState.basePath || '',
  env: EnvOverrides | undefined = cliState.env,
): Promise<TestCase[]> {
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () => loadTestsFromGlobWithEnv(loadTestsGlob, basePath, env)),
  );
}

async function loadTestsFromGlobWithEnv(
  loadTestsGlob: string,
  basePath: string,
  env: EnvOverrides | undefined,
  loadProviders = true,
): Promise<TestCase[]> {
  loadTestsGlob = renderEnvOnlyInObject(loadTestsGlob);
  if (loadTestsGlob.startsWith('huggingface://datasets/')) {
    telemetry.record('feature_used', {
      feature: 'huggingface dataset',
    });
    return preserveRemoteTests(await fetchHuggingFaceDataset(loadTestsGlob));
  }

  if (loadTestsGlob.startsWith('file://')) {
    loadTestsGlob = loadTestsGlob.slice('file://'.length);
  }
  const resolvedPath = path.resolve(basePath, loadTestsGlob);

  const testFiles: string[] = fs.existsSync(resolvedPath)
    ? [resolvedPath]
    : globSync(
        path.resolve(
          escapeGlob(path.resolve(basePath), { windowsPathsNoEscape: true }),
          path.relative(path.resolve(basePath), resolvedPath),
        ),
        {
          windowsPathsNoEscape: true,
        },
      );

  // Check for possible function names in the path (Windows-aware)
  const pathWithoutFunction = stripFunctionSuffix(resolvedPath);
  // Only add the file if it's not already included by glob and it's a special file type
  if (
    (isJavascriptFile(pathWithoutFunction) || pathWithoutFunction.endsWith('.py')) &&
    !testFiles.some((file) => file === resolvedPath || file === pathWithoutFunction)
  ) {
    testFiles.push(resolvedPath);
  }

  if (loadTestsGlob.startsWith('https://docs.google.com/spreadsheets/')) {
    testFiles.push(loadTestsGlob);
  }

  const _deref = async (testCases: TestCase[], file: string) => {
    logger.debug(`Dereferencing test file: ${file}`);
    return (await $RefParser.dereference(testCases)) as TestCase[];
  };

  const ret: TestCase[] = [];
  if (testFiles.length < 1) {
    const message = `No test files found for path: ${resolvedPath}`;
    if (!hasGlobMagic(path.relative(path.resolve(basePath), resolvedPath))) {
      throw new Error(message);
    }
    logger.warn(message);
    return ret;
  }
  for (const testFile of testFiles) {
    let testCases: TestCase[] | undefined;
    // Extract path without function name (Windows-aware)
    const pathWithoutFunction = stripFunctionSuffix(testFile);

    if (
      testFile.endsWith('.csv') ||
      testFile.startsWith('https://docs.google.com/spreadsheets/') ||
      isJavascriptFile(pathWithoutFunction) ||
      pathWithoutFunction.endsWith('.py') ||
      getExcelWorkbookPath(testFile)
    ) {
      testCases = await readStandaloneTestsFile(testFile, basePath);
    } else if (testFile.endsWith('.yaml') || testFile.endsWith('.yml')) {
      const rawContent = loadYaml(await fsPromises.readFile(testFile, 'utf-8'));
      testCases = maybeLoadConfigFromExternalFile(rawContent) as TestCase[];
      testCases = await _deref(testCases, testFile);
    } else if (testFile.endsWith('.jsonl')) {
      const fileContent = await fsPromises.readFile(testFile, 'utf-8');
      const rawCases = parseJsonlLines(fileContent, testFile);
      testCases = maybeLoadConfigFromExternalFile(rawCases) as TestCase[];
      testCases = await _deref(testCases, testFile);
    } else if (testFile.endsWith('.json')) {
      const fileContent = await fsPromises.readFile(testFile, 'utf8');
      const rawContent = parseJsonOrThrow(
        fileContent,
        `Failed to parse JSON test file ${testFile}`,
      );
      testCases = maybeLoadConfigFromExternalFile(rawContent) as TestCase[];
      testCases = await _deref(testCases, testFile);
    } else {
      throw new Error(`Unsupported file type for test file: ${testFile}`);
    }

    if (testCases) {
      if (!Array.isArray(testCases) && typeof testCases === 'object') {
        testCases = [testCases];
      }
      for (const testCase of testCases) {
        ret.push(
          await readTestWithEnv(
            testCase,
            basePath,
            false,
            env,
            loadProviders,
            path.dirname(testFile),
          ),
        );
      }
    }
  }
  return ret;
}

export async function readTests(
  tests: TestSuiteConfig['tests'],
  basePath: string = cliState.basePath || '',
  env: EnvOverrides | undefined = cliState.env,
): Promise<TestCase[]> {
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () => readTestsWithEnv(tests, basePath, env)),
  );
}

/** Parse source files once and retain declarative rows for persistence and replay. */
export async function readTestConfigs(
  tests: TestSuiteConfig['tests'],
  basePath: string = cliState.basePath || '',
  env: EnvOverrides | undefined = cliState.env,
): Promise<TestCase[]> {
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () => readTestsWithEnv(tests, basePath, env, false)),
  );
}

function usesStandaloneWorkbookLoader(source: string, basePath: string): boolean {
  const workbookPath = getExcelWorkbookPath(source);
  // A sheet name can contain glob characters. Expand only bare workbook globs.
  return (
    workbookPath !== undefined &&
    (workbookPath !== source ||
      !hasGlobMagic(workbookPath) ||
      fs.existsSync(path.resolve(basePath, workbookPath)))
  );
}

async function readTestsWithEnv(
  tests: TestSuiteConfig['tests'],
  basePath: string,
  env: EnvOverrides | undefined,
  loadProviders = true,
): Promise<TestCase[]> {
  const loadStandalone = async (source: string, config?: Record<string, any>) => {
    source = renderEnvOnlyInObject(source);
    const tests = await readStandaloneTestsFile(source, basePath, config);
    if (isRemoteTestsReference(source)) {
      // Resolve local provider and vars references only for local sources.
      return tests;
    }
    const { pathWithoutFunction } = getStandaloneTestsFileMetadata(source, basePath);
    return Promise.all(
      tests.map((test) =>
        readTestWithEnv(
          test,
          basePath,
          false,
          env,
          loadProviders,
          basePath,
          path.dirname(pathWithoutFunction),
        ),
      ),
    );
  };

  if (typeof tests === 'string') {
    const source = renderEnvOnlyInObject(tests);
    if (source.startsWith('az://')) {
      return loadStandalone(source);
    }
    // Points to a tests file with multiple test cases
    if (source.endsWith('yaml') || source.endsWith('yml')) {
      return loadTestsFromGlobWithEnv(source, basePath, env, loadProviders);
    }
    const withoutScheme = source.replace(/^file:\/\//, '');
    if (!hasGlobMagic(withoutScheme) || fs.existsSync(path.resolve(basePath, withoutScheme))) {
      // Preserve standalone parsing for literal files, including names with glob characters.
      return loadStandalone(source);
    }
    // Use the original reference so the array loader renders env templates consistently.
    tests = [tests];
  } else if (
    typeof tests === 'object' &&
    tests !== null &&
    !Array.isArray(tests) &&
    'path' in tests &&
    typeof tests.path === 'string'
  ) {
    return loadStandalone(tests.path, tests.config);
  }
  if (!Array.isArray(tests)) {
    if (tests !== undefined && tests !== null) {
      logger.warn(dedent`
        Warning: Unsupported 'tests' format in promptfooconfig.yaml.
        Expected: string, string[], or TestCase[], but received: ${typeof tests}

        Please check your configuration file and ensure the 'tests' field is correctly formatted.
        For more information, visit: https://promptfoo.dev/docs/configuration/reference/#test-case
      `);
    }
    return [];
  }

  const ret: TestCase[] = [];
  for (const entry of tests) {
    const globOrTest = typeof entry === 'string' ? renderEnvOnlyInObject(entry) : entry;
    if (typeof globOrTest === 'string') {
      // Extract path without function name (Windows-aware)
      const pathWithoutScheme = globOrTest.replace(/^file:\/\//, '');
      const pathWithoutFunction = stripFunctionSuffix(pathWithoutScheme);
      // Read standalone sources, then resolve provider and vars references for local rows.
      if (
        isRemoteTestsReference(globOrTest) ||
        isJavascriptFile(pathWithoutFunction) ||
        pathWithoutFunction.endsWith('.py') ||
        usesStandaloneWorkbookLoader(pathWithoutScheme, basePath) ||
        pathWithoutFunction !== pathWithoutScheme
      ) {
        ret.push(...(await loadStandalone(globOrTest)));
      } else {
        // Resolve globs for other file types
        ret.push(...(await loadTestsFromGlobWithEnv(globOrTest, basePath, env, loadProviders)));
      }
    } else if (isRemoteTestCase(globOrTest as TestCase)) {
      ret.push(globOrTest as TestCase);
    } else if ('path' in globOrTest) {
      ret.push(...(await loadStandalone(globOrTest.path, globOrTest.config)));
    } else {
      // Load individual TestCase
      ret.push(
        await readTestWithEnv(
          globOrTest as TestCaseWithVarsFile,
          basePath,
          false,
          env,
          loadProviders,
        ),
      );
    }
  }

  if (
    ret.some((testCase) => testCase.vars?.assert) &&
    !getEnvBool('PROMPTFOO_NO_TESTCASE_ASSERT_WARNING')
  ) {
    logger.warn(dedent`
      Warning: Found 'assert' key in vars. This is likely a mistake in your configuration.

      'assert' should be *unindented* so it is under the test itself, not vars. For example:

      tests:
        - vars:
            foo: bar
          assert:
            - type: contains
              value: "bar"

      To disable this message, set the environment variable PROMPTFOO_NO_TESTCASE_ASSERT_WARNING=1.
    `);
  }

  return ret;
}

/**
 * Strip a trailing `:functionName` suffix from a resolved path.
 *
 * Mirrors the last-colon rule used by `getStandaloneTestsFileMetadata` and
 * `loadTestsFromGlob`, including their Windows drive-letter guard.
 */
function stripFunctionSuffix(resolvedPath: string): string {
  // `> 1` is itself the Windows drive-letter guard, since a drive colon is always at
  // index 1 -- which is how both of those functions express the same rule.
  const lastColonIndex = resolvedPath.lastIndexOf(':');
  return lastColonIndex > 1 ? resolvedPath.slice(0, lastColonIndex) : resolvedPath;
}

/** References the loader fetches over the network rather than reading from disk. */
export function isRemoteTestsReference(reference: string): boolean {
  return reference.includes('://') && !reference.startsWith('file://');
}

function hasGlobMagic(reference: string): boolean {
  return hasMagic(reference, { windowsPathsNoEscape: true, magicalBraces: true });
}

/**
 * Resolve a single `tests` string reference to the file paths the loader will read.
 *
 * Globs are expanded with the same `globSync` call `loadTestsFromGlob` uses, because
 * chokidar does not expand glob patterns itself. Only concrete files are returned:
 * watching a pattern's parent directory instead would rerun the evaluation on every
 * unrelated edit beneath it, including the run's own output file.
 */
function resolveTestsFileReference(reference: string, basePath: string): string[] {
  reference = renderEnvOnlyInObject(reference);
  const withoutScheme = reference.replace(/^file:\/\//, '');
  if (isRemoteTestsReference(withoutScheme)) {
    return [];
  }

  const resolved = path.resolve(basePath, withoutScheme);
  if (hasGlobMagic(withoutScheme)) {
    const matches = globSync(
      path.resolve(
        escapeGlob(path.resolve(basePath), { windowsPathsNoEscape: true }),
        path.relative(path.resolve(basePath), resolved),
      ),
      { windowsPathsNoEscape: true },
    );
    if (matches.length > 0) {
      return matches.map((match) => getExcelWorkbookPath(match) ?? match);
    }
    // No matches: fall through, since the reference may be a literal filename that
    // happens to contain a glob metacharacter.
  }

  // A concrete path. Only strip a `:functionName` suffix for script references, so that
  // a vars file whose name legally contains a colon is still watched in full.
  const withoutSheet = getExcelWorkbookPath(resolved) ?? resolved;
  const withoutFunction = stripFunctionSuffix(withoutSheet);
  const isScript = isJavascriptFile(withoutFunction) || withoutFunction.endsWith('.py');
  return [isScript ? withoutFunction : withoutSheet];
}

/**
 * Collect `file://` references contained inside a resolved tests file.
 *
 * Only declarative formats are inspected. Reading is best effort: a malformed or
 * unreadable file is left to the loader to report, since this runs only to decide what
 * to watch.
 */
function collectNestedFileReferences(
  testsFile: string,
  basePath: string,
  varsBasePath: string,
): string[] {
  const ext = parsePath(testsFile).ext.slice(1).toLowerCase();
  if (!['yaml', 'yml', 'json', 'jsonl'].includes(ext)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(testsFile, 'utf-8');
    const parsed =
      ext === 'json'
        ? JSON.parse(raw)
        : ext === 'jsonl'
          ? parseJsonlLines(raw, testsFile)
          : loadYaml(raw);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const varsFiles = rows.flatMap((row) =>
      row && (typeof row.vars === 'string' || Array.isArray(row.vars))
        ? resolveTestsWatchPaths([{ vars: row.vars }], varsBasePath)
        : [],
    );
    // Nested var references follow the declaring row. Top-level paths and providers
    // retain their existing resolution bases, including standalone scalar sources.
    const scopedRows = rows.map((row) => {
      if (row?.vars && !Array.isArray(row.vars) && typeof row.vars === 'object') {
        if (!isRemoteTestCase(row)) {
          for (const value of Object.values(row.vars)) {
            const alternatives =
              expandsVarArrays(row, cliState.config?.defaultTest) && isVarAlternatives(value)
                ? value
                : [value];
            for (const item of alternatives) {
              const directory = typeof item === 'string' ? basePath : path.dirname(testsFile);
              varsFiles.push(...collectConfigFileReferences(item, directory));
            }
          }
        }
        row = { ...row, vars: undefined };
      }
      const provider = row?.provider;
      const id = typeof provider === 'string' ? provider : provider?.id;
      if (typeof id !== 'string' || !id.startsWith('file://')) {
        return row;
      }
      const script = stripFunctionSuffix(renderEnvOnlyInObject(id).slice('file://'.length));
      if (!script.endsWith('.py') && !isJavascriptFile(script)) {
        return row;
      }
      const resolvedId = absoluteVarsFileReference(id, varsBasePath);
      return {
        ...row,
        provider: typeof provider === 'string' ? resolvedId : { ...provider, id: resolvedId },
      };
    });
    return [...collectConfigFileReferences(scopedRows, basePath), ...varsFiles];
  } catch {
    return [];
  }
}

/**
 * Collect `file://` references nested anywhere inside a parsed value.
 *
 * Used for a test generator's `config` object, which `readStandaloneTestsFile` passes
 * through `maybeLoadConfigFromExternalFile` before invoking the generator, and for the
 * contents of a declarative tests file.
 */
function collectConfigFileReferences(value: unknown, basePath: string): string[] {
  return collectVarReferences(value).flatMap((ref) =>
    ref.startsWith('file://') ? resolveTestsFileReference(ref, basePath) : [],
  );
}

/**
 * Resolve the filesystem paths that a `tests` config reads, for watch mode.
 *
 * `readTests` accepts a bare file reference, a test-generator object, or an array of
 * either plus inline test cases. This mirrors that resolution so the watcher and the
 * loader agree on which files feed an evaluation, rather than duplicating the rules.
 *
 * Must be called with the raw `tests` value from the config file. `combineConfigs`
 * expands references into concrete test cases and discards the original reference.
 */
export function resolveTestsWatchPaths(
  tests: TestSuiteConfig['tests'],
  basePath: string = cliState.basePath || '',
): string[] {
  if (tests == null) {
    return [];
  }

  const entries = Array.isArray(tests) ? tests : [tests];
  const paths = entries.flatMap((entry): string[] => {
    if (typeof entry === 'string') {
      // A tests file may itself point at more files, e.g. a case with
      // `vars: {data: file://vars.yaml}`. The loader reads those before the resolved
      // config is built, so collect them here as well.
      const source = renderEnvOnlyInObject(entry).replace(/^file:\/\//, '');
      const useSourceDirectory =
        Array.isArray(tests) ||
        source.endsWith('yaml') ||
        source.endsWith('yml') ||
        (hasGlobMagic(source) && !fs.existsSync(path.resolve(basePath, source)));
      return resolveTestsFileReference(entry, basePath).flatMap((file) => [
        file,
        ...collectNestedFileReferences(
          file,
          basePath,
          useSourceDirectory ? path.dirname(file) : basePath,
        ),
      ]);
    }
    if (!entry || typeof entry !== 'object') {
      return [];
    }
    if ('path' in entry && typeof entry.path === 'string') {
      return [
        ...resolveTestsFileReference(entry.path, basePath),
        ...collectConfigFileReferences((entry as { config?: unknown }).config, basePath),
      ];
    }
    if ('vars' in entry && entry.vars) {
      // `vars` may be a file reference, or a list of them, rather than a mapping, e.g.
      // `{ vars: 'vars/*.yaml' }`. loadTestWithVars() hands both forms straight to
      // readTestFiles(), so they carry no file:// scheme and resolve as written.
      if (typeof entry.vars === 'string' || Array.isArray(entry.vars)) {
        const references = Array.isArray(entry.vars) ? entry.vars : [entry.vars];
        return references.flatMap((value) =>
          typeof value === 'string' ? resolveTestsFileReference(value, basePath) : [],
        );
      }
      // Remote rows are data. Only dependencies in authored variables belong in watch mode.
      return entry.metadata?.__promptfoo?.remote
        ? []
        : collectConfigFileReferences(entry.vars, basePath);
    }
    return [];
  });

  return Array.from(new Set(paths));
}
