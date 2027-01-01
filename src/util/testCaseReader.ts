import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import { parse as parsePath } from 'path';

import $RefParser from '@apidevtools/json-schema-ref-parser';
import { parse as parseCsv } from 'csv-parse/sync';
import dedent from 'dedent';
import { escape as escapeGlob, globSync, hasMagic } from 'glob/raw';
import cliState from '../cliState';
import {
  getConfigLiteralKeys,
  getLiteralVarNames,
  processConfigField,
} from '../contracts/literalVars';
import { testCaseFromCsvRow } from '../csv';
import { getEnvBool, getEnvString } from '../envars';
import { importModule } from '../esm';
import { fetchCsvFromGoogleSheet } from '../googleSheets';
import { fetchHuggingFaceDataset } from '../integrations/huggingfaceDatasets';
import logger from '../logger';
import { fetchCsvFromSharepoint } from '../microsoftSharepoint';
import { loadApiProvider } from '../providers/index';
import { runPython } from '../python/pythonUtils';
import telemetry from '../telemetry';
import { isApiProvider } from '../types/providers';
import { parseAzureBlobUri, readAzureBlobText, sanitizeAzureBlobUriForError } from './azureBlob';
import {
  authoredChoices,
  containsFileReference,
  fileReferenceCache,
  isFileContainer,
  localFilePath,
  maybeLoadConfigFromExternalFile,
  recordChoices,
} from './file';
import { isJavascriptFile } from './fileExtensions';
import { renderEnvOnlyInObject } from './render';
import { isRuntimeVar } from './runtimeVars';
import { getExcelWorkbookPath, parseXlsxFile } from './xlsx';
import { loadYaml } from './yamlLoad';

import type {
  CsvRow,
  EnvOverrides,
  ProviderOptions,
  TestCase,
  TestCaseWithVarsFile,
  TestSuiteConfig,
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

export async function readTestFiles(
  pathOrGlobs: string | string[],
  basePath: string = cliState.basePath || '',
  loadedKeys?: Set<string>,
  literalKeys?: string[],
): Promise<Record<string, string | string[] | object>> {
  if (typeof pathOrGlobs === 'string') {
    pathOrGlobs = [pathOrGlobs];
  }

  const ret: Record<string, string | string[] | object> = {};
  for (const pathOrGlob of pathOrGlobs) {
    const resolvedPath = path.resolve(basePath, pathOrGlob);

    const paths = globSync(resolvedPath, {
      windowsPathsNoEscape: true,
    });

    for (const p of paths) {
      const rawData = loadYaml(await fsPromises.readFile(p, 'utf-8'));
      for (const [key, value] of Object.entries(rawData ?? {})) {
        // A later vars file can replace a previously loaded variable. Only mark
        // values that actually contain file inputs, never plain package choices.
        loadedKeys?.delete(key);
        // A protected reference still needs to stay inert on the later renderer pass.
        const literal = isRuntimeVar(key) || literalKeys?.includes(key);
        if (!literal && loadedKeys && containsFileReference(value)) {
          loadedKeys.add(key);
        }
        const loaded = literal
          ? value
          : processConfigField(rawData as object, key, value, (child) =>
              mapVarsFileReferences(child, (ref) =>
                maybeLoadConfigFromExternalFile(
                  ref,
                  undefined,
                  varBasePath(value, path.dirname(p), cliState.basePath),
                ),
              ),
            );
        if (loadedKeys?.has(key) && Array.isArray(value) && Array.isArray(loaded)) {
          recordChoices(key, value, loaded);
        }
        Object.defineProperty(ret, key, {
          value: loaded,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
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

function getTestGeneratorPath(reference: string): string | undefined {
  const file = stripFunctionSuffix(reference);
  return isJavascriptFile(file) || file.endsWith('.py') ? file : undefined;
}

function getLocalTestWorkbookPath(reference: string): string | undefined {
  const workbook = getExcelWorkbookPath(reference);
  if (!workbook || workbook === reference) {
    return workbook;
  }

  // A colon cannot appear in a sheet name. Otherwise prefer the workbook over a literal file.
  const script = getTestGeneratorPath(reference);
  if (script && script !== reference) {
    return undefined;
  }
  // Without a workbook, let the YAML loader handle both exact filenames and globs.
  const fallback = /\.ya?ml$/.test(reference) || (script && fs.existsSync(reference));
  return fallback && !fs.existsSync(workbook) ? undefined : workbook;
}

async function readLocalStandaloneTestsFile(
  varsPath: string,
  basePath: string,
  finalConfig: Record<string, any> | undefined,
): Promise<TestCase[]> {
  const { resolvedVarsPath, pathWithoutFunction, maybeFunctionName, fileExtension } =
    getStandaloneTestsFileMetadata(varsPath, basePath);

  const workbook = getLocalTestWorkbookPath(resolvedVarsPath);
  if (!workbook && isJavascriptFile(pathWithoutFunction)) {
    telemetry.record('feature_used', {
      feature: 'js tests file',
    });
    return readJavascriptTestCases(pathWithoutFunction, maybeFunctionName, finalConfig);
  }
  if (workbook) {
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
    const tests = csvRowsToTestCases(rows);
    // Flat YAML cells have already been decoded here. A structured result can
    // contain file URLs from the data, which must not trigger a second read.
    for (const [index, test] of tests.entries()) {
      const raw = Array.isArray(rawContent) ? rawContent[index] : rawContent;
      const loaded = Object.entries(rows[index]).flatMap(([key, value]) => {
        const source = typeof raw === 'string' ? raw : raw?.[key];
        return isDecodedCell(source, value) ? [key.trim()] : [];
      });
      markLoadedVars(test, loaded);
    }
    return tests;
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
    skip_empty_lines: true,
  });
}

async function readLocalCsvRows(resolvedVarsPath: string): Promise<CsvRow[]> {
  const fileBytes = await fsPromises.readFile(resolvedVarsPath);
  return parseCsvRows(decodeUtf8CsvFile(fileBytes, resolvedVarsPath));
}

/**
 * Decodes a local CSV test file as strict UTF-8.
 *
 * Decoding with the 'utf-8' encoding name replaces invalid bytes with U+FFFD, so a CSV saved in
 * a legacy code page (Excel's default "CSV (Comma delimited)" on Windows) would load as corrupted
 * text whose assertions still match.
 */
function decodeUtf8CsvFile(fileBytes: Uint8Array, filePath: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(fileBytes);
  } catch {
    throw new Error(
      `CSV test file ${filePath} is not valid UTF-8. Save it with UTF-8 encoding (in Excel: "CSV UTF-8 (Comma delimited)"), or use the .xlsx file directly.`,
    );
  }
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
  for (const [lineIndex, line] of fileContent
    .replace(/^\uFEFF/, '')
    .split('\n')
    .entries()) {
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

function isDecodedCell(source: unknown, value: unknown): boolean {
  if (!isFileContainer(value)) {
    return false;
  }
  // Text alternatives retain their regular scalar template behavior.
  if (
    Array.isArray(source) &&
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string')
  ) {
    return false;
  }
  // A file can contain its own relative URL. Its source still identifies it as data.
  return containsFileReference(source);
}

// Keep a template tied to its variable, position and value across JSON round
// trips. Loading a saved config must never authorize file or package references.
function templateChoiceId(name: string, index: number, item: unknown) {
  if (typeof item === 'string' && /\{[{%#]/.test(item) && !/^(?:file:\/\/|package:)/.test(item)) {
    return createHash('sha256')
      .update(JSON.stringify([name, index, item]))
      .digest('base64url');
  }
}

function markLoadedVars(test: TestCase, keys: string[]) {
  if (!keys.length) {
    return;
  }
  const templates: string[] = [];
  for (const key of keys) {
    const list = test.vars?.[key];
    if (Array.isArray(list)) {
      authoredChoices(key, list)?.forEach((item, index) => {
        const id = templateChoiceId(key, index, item);
        if (id) {
          templates.push(id);
        }
      });
    }
  }
  test.metadata = {
    ...test.metadata,
    __promptfoo: {
      ...test.metadata?.__promptfoo,
      varsFileKeys: keys,
      ...(templates.length && { varsFileTemplates: templates }),
    },
  };
}

// Consume saved markers only when reading local configuration, before hooks.
function restoreTemplateChoices(test: TestCase) {
  const { varsFileTemplates, ...rest } = test.metadata?.__promptfoo ?? {};
  if (!test.vars || !Array.isArray(varsFileTemplates)) {
    return;
  }
  test.metadata = { ...test.metadata, __promptfoo: rest };
  const saved = new Set(varsFileTemplates);
  for (const name of getLiteralVarNames(test, 'vars', 'varsFileKeys') ?? []) {
    const list = test.vars[name];
    if (
      !Array.isArray(list) ||
      authoredChoices(name, list) ||
      isRuntimeVar(name) ||
      getLiteralVarNames(test)?.includes(name)
    ) {
      continue;
    }
    const choices = list.map((item, index) => {
      const id = templateChoiceId(name, index, item);
      return id && saved.has(id) ? item : undefined;
    });
    const copy = list.slice();
    test.vars[name] = copy;
    recordChoices(name, choices, copy);
  }
}

async function loadTestWithVars(
  testCase: TestCaseWithVarsFile,
  testBasePath: string,
): Promise<TestCase> {
  const ret: TestCase = { ...testCase, vars: undefined };
  if (typeof testCase.vars === 'string' || Array.isArray(testCase.vars)) {
    const keys = new Set<string>();
    ret.vars = await readTestFiles(testCase.vars, testBasePath, keys, getLiteralVarNames(testCase));
    markLoadedVars(ret, [...keys]);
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

function mapVarsFileReferences(
  value: unknown,
  resolveReference: (reference: string) => unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (typeof value === 'string' && value.startsWith('file://')) {
    return resolveReference(value);
  }
  if (!isFileContainer(value)) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  const result = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, result);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(result, key, {
      value: processConfigField(value, key, item, (child) =>
        mapVarsFileReferences(child, resolveReference, seen),
      ),
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  return result;
}

function absoluteVarsFileReference(value: string, basePath: string): string {
  return `file://${path.resolve(basePath, localFilePath(renderEnvOnlyInObject(value)))}`;
}

// generateVarCombinations treats a string-first list as scalar alternatives.
function varBasePath<T extends string | undefined>(
  value: unknown,
  nested: string,
  scalar: T,
): string | T {
  return typeof value === 'string' || (Array.isArray(value) && typeof value[0] === 'string')
    ? scalar
    : nested;
}

function excludedVarNames(test: TestCaseWithVarsFile): Set<string> {
  return new Set([
    ...(getLiteralVarNames(test) ?? []),
    ...(getLiteralVarNames(test, 'vars', 'varsFileKeys') ?? []),
  ]);
}

function resolveVarFileReferences(
  test: TestCase,
  nestedBasePath: string,
  scalarBasePath?: string,
): TestCase['vars'] {
  if (!test.vars) {
    return test.vars;
  }
  const excluded = excludedVarNames(test);
  const result = { ...test.vars };
  const cache = fileReferenceCache(test.vars, result);
  for (const [key, value] of Object.entries(test.vars)) {
    const base = varBasePath(value, nestedBasePath, scalarBasePath);
    if (base !== undefined && !isRuntimeVar(key) && !excluded.has(key)) {
      result[key] = mapVarsFileReferences(
        value,
        (ref) => absoluteVarsFileReference(ref, base),
        cache(undefined, base),
      ) as typeof value;
    }
  }
  return result;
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
    if (isRemoteTestCase(rawTestCase)) {
      return rawTestCase as TestCase;
    }
    testCase = await loadTestWithVars(rawTestCase, effectiveBasePath);
  } else {
    testCase = await loadTestWithVars(test, sourceBasePath);
  }

  testCase.vars = resolveVarFileReferences(
    testCase,
    typeof test === 'string' ? effectiveBasePath : nestedBasePath,
    loadProviders ? undefined : basePath,
  );

  if (loadProviders) {
    restoreTemplateChoices(testCase);
  }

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

  const script = getTestGeneratorPath(resolvedPath);
  if (script && !testFiles.some((file) => file === resolvedPath || file === script)) {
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

    if (
      testFile.endsWith('.csv') ||
      testFile.startsWith('https://docs.google.com/spreadsheets/') ||
      getTestGeneratorPath(testFile) ||
      getLocalTestWorkbookPath(testFile)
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
        fileContent.replace(/^\uFEFF/, ''),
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

function resolveStandaloneWorkbook(source: string, basePath: string): string | undefined {
  if (isRemoteTestsReference(source)) {
    return undefined;
  }
  const resolved = path.resolve(basePath, source);
  const workbook = getLocalTestWorkbookPath(resolved);
  // A sheet name can contain glob characters. Expand only bare workbook globs.
  return workbook === resolved && hasGlobMagic(source) && !fs.existsSync(resolved)
    ? undefined
    : workbook;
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
    const withoutScheme = source.replace(/^file:\/\//, '');
    if (source.startsWith('az://') || resolveStandaloneWorkbook(withoutScheme, basePath)) {
      return loadStandalone(source);
    }
    // Points to a tests file with multiple test cases
    if (source.endsWith('yaml') || source.endsWith('yml')) {
      return loadTestsFromGlobWithEnv(source, basePath, env, loadProviders);
    }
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
    if (tests != null) {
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
      const pathWithoutScheme = globOrTest.replace(/^file:\/\//, '');
      // Read standalone sources, then resolve provider and vars references for local rows.
      if (
        isRemoteTestsReference(globOrTest) ||
        stripFunctionSuffix(pathWithoutScheme) !== pathWithoutScheme ||
        getTestGeneratorPath(pathWithoutScheme) ||
        resolveStandaloneWorkbook(pathWithoutScheme, basePath)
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
  const withoutScheme = localFilePath(reference);
  if (isRemoteTestsReference(withoutScheme)) {
    return [];
  }

  const resolved = path.resolve(basePath, withoutScheme);
  const workbook = resolveStandaloneWorkbook(withoutScheme, basePath);
  const script = getTestGeneratorPath(resolved);
  const candidate = getExcelWorkbookPath(resolved);
  if (candidate && (workbook || script || fs.existsSync(resolved))) {
    return [workbook ?? script ?? resolved];
  }
  if (candidate || hasGlobMagic(withoutScheme)) {
    const matches = globSync(
      path.resolve(
        escapeGlob(path.resolve(basePath), { windowsPathsNoEscape: true }),
        path.relative(path.resolve(basePath), resolved),
      ),
      { windowsPathsNoEscape: true },
    );
    if (matches.length > 0) {
      return matches.map((match) => getLocalTestWorkbookPath(match) ?? match);
    }
    // No matches: fall through, since the reference may be a literal filename that
    // happens to contain a glob metacharacter.
  }

  return [script ?? resolved];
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
        ? JSON.parse(raw.replace(/^\uFEFF/, ''))
        : ext === 'jsonl'
          ? parseJsonlLines(raw, testsFile)
          : loadYaml(raw);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const varsFiles = rows.flatMap((row) =>
      row ? collectVarFiles(row, basePath, path.dirname(testsFile), varsBasePath) : [],
    );
    // Handle vars separately above. Script providers use the row's directory,
    // while provider config files keep using the config directory.
    const localRows = rows.filter((row) => row && !isRemoteTestCase(row));
    const scopedRows = localRows.map(({ vars: _vars, ...row }) => {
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
function collectConfigFileReferences(
  value: unknown,
  basePath: string,
  cache = fileReferenceCache(),
  literalKeys?: string[] | true,
): string[] {
  if (literalKeys === true) {
    return [];
  }
  if (typeof value === 'string') {
    return value.startsWith('file://') ? resolveTestsFileReference(value, basePath) : [];
  }
  if (!isFileContainer(value)) {
    return [];
  }
  // A YAML anchor can make a config self-referential, which would recurse forever.
  // Visiting each node once also keeps a widely shared anchor from being re-expanded.
  const seen = cache(literalKeys, basePath);
  if (seen.has(value)) {
    return [];
  }
  seen.set(value, value);
  return Object.entries(value).flatMap(([key, item]) =>
    literalKeys?.includes(key)
      ? []
      : collectConfigFileReferences(item, basePath, cache, getConfigLiteralKeys(value, key)),
  );
}

function collectVarFiles(
  test: TestCaseWithVarsFile,
  basePath: string,
  nestedBasePath = basePath,
  varsBasePath = basePath,
): string[] {
  const { vars } = test;
  if (!vars || isRemoteTestCase(test)) {
    return [];
  }
  if (typeof vars === 'string' || Array.isArray(vars)) {
    // Bare vars-file imports follow the tests file unless the source is standalone.
    return (Array.isArray(vars) ? vars : [vars]).flatMap((ref) =>
      resolveTestsFileReference(ref, varsBasePath).flatMap((file) => {
        try {
          // Watch references declared in the vars file, never paths in their contents.
          const raw = loadYaml(fs.readFileSync(file, 'utf8'));
          if (isFileContainer(raw) && !Array.isArray(raw)) {
            const row = { ...test, vars: raw as TestCase['vars'] };
            return [file, ...collectVarFiles(row, basePath, path.dirname(file))];
          }
        } catch {
          // Keep watching the source itself while the user fixes it.
        }
        return [file];
      }),
    );
  }
  const excluded = excludedVarNames(test);
  const cache = fileReferenceCache(vars);
  return Object.entries(vars).flatMap(([key, value]) =>
    isRuntimeVar(key) || excluded.has(key)
      ? []
      : collectConfigFileReferences(value, varBasePath(value, nestedBasePath, basePath), cache),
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
        ...resolveTestsFileReference(entry.path, basePath).flatMap((file) => [
          file,
          ...collectNestedFileReferences(file, basePath, basePath),
        ]),
        ...collectConfigFileReferences((entry as { config?: unknown }).config, basePath),
      ];
    }
    return 'vars' in entry ? collectVarFiles(entry, basePath) : [];
  });

  return Array.from(new Set(paths));
}
