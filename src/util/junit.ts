import * as fsPromises from 'fs/promises';

import { XMLBuilder } from 'fast-xml-parser';
import { ResultFailureReason } from '../types';
import { sha256 } from './createHash';
import {
  getAssertionsIdentity,
  getFailedAssertionLabels,
  getPromptIdentity,
  getRedteamPluginId,
  getTargetDefaults,
  getTargetOverrides,
  getTestOptionsIdentity,
  hashConversationId,
  stableStringify,
} from './json';

import type Eval from '../models/eval';
import type EvalResult from '../models/evalResult';
import type { EvaluateResult } from '../types';

const MAX_JUNIT_NAME_LENGTH = 512;
const MAX_JUNIT_DETAIL_LENGTH = 8192;
const JUNIT_ASSERTION_FAILURE_MESSAGE = 'Assertion failed';
const JUNIT_EVALUATION_ERROR_MESSAGE = 'Evaluation error';
const INVALID_XML_CHARACTERS = /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu;

export type ProjectedEvalResult = ReturnType<typeof projectEvalResult>;

type JunitSuite = {
  displayName: string;
  errors: number;
  failures: number;
  testcases: { testIdx: number; testcase: Record<string, unknown> }[];
  timeMs: number;
};

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  const cutoff = maxLength - 3;
  const end = (value.codePointAt(cutoff - 1) ?? 0) > 0xffff ? cutoff + 1 : cutoff;
  return `${value.slice(0, end)}...`;
}

function normalizeInlineText(value: string | undefined, fallback: string): string {
  // Collapse whitespace first so forbidden whitespace (vertical tab, form feed)
  // separates words instead of joining them, then drop what XML rejects and
  // collapse again to close the gaps it left behind. Sanitizing before
  // truncating keeps the visible text as long as the limit allows.
  const sanitized = (value ?? '')
    .replace(/\s+/g, ' ')
    .replace(INVALID_XML_CHARACTERS, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateText(sanitized || fallback, MAX_JUNIT_NAME_LENGTH);
}

function nonnegativeDurationMs(durationMs: number | undefined): number {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : 0;
}

function formatDurationSeconds(durationMs: number | undefined): string {
  return Number((nonnegativeDurationMs(durationMs) / 1000).toFixed(3)).toString();
}

function getEvaluationTimestamp(evalRecord: Eval): string | undefined {
  const date = new Date(evalRecord.createdAt);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function getTestCaseName(result: ProjectedEvalResult): string {
  const prefix = `test ${result.testIdx + 1}`;
  const description = normalizeInlineText(result.description || result.testCase.description, '');
  return description ? `${prefix}: ${description}` : prefix;
}

function getFailureDetails(result: ProjectedEvalResult): string {
  const lines = [`Score: ${result.score}`, `Reason: ${JUNIT_ASSERTION_FAILURE_MESSAGE}`];
  const failedAssertionLabels = getFailedAssertionLabels(result.gradingResult);

  if (failedAssertionLabels.length > 0) {
    lines.push('Failed assertions:');
    for (const label of failedAssertionLabels) {
      lines.push(`- ${label}`);
    }
  }

  return truncateText(
    lines.join('\n').replace(INVALID_XML_CHARACTERS, ''),
    MAX_JUNIT_DETAIL_LENGTH,
  );
}

function getInputHash(stored: unknown, value: unknown): string {
  return typeof stored === 'string' ? stored : sha256(stableStringify(value));
}

function getProviderConfigHash(result: EvalResult | EvaluateResult) {
  const defaults =
    'config' in result.provider ? getTargetDefaults(result.provider.config) : undefined;
  const storedHash = result.metadata?.__promptfoo?.providerConfigHash;
  const overrides = getTargetOverrides(result.prompt.config);
  const storedOverrides = result.metadata?.__promptfoo?.targetOverridesHash;
  if (typeof storedOverrides === 'string' || Object.keys(overrides).length > 0) {
    return sha256(
      stableStringify([
        typeof storedHash === 'string' ? storedHash : defaults,
        typeof storedOverrides === 'string' ? storedOverrides : overrides,
      ]),
    );
  }
  return typeof storedHash === 'string' || defaults
    ? getInputHash(storedHash, defaults)
    : undefined;
}

// SARIF classifies findings by these fields, so read them before export strips metadata or grading results.
// An imported row can come from a stripped export, which keeps a copy of them.
function getClassification(result: EvalResult | EvaluateResult | undefined) {
  const metadata = result?.testCase?.metadata;
  const saved = result?.metadata?.__promptfoo;
  const savedAssertions: string[] =
    !result?.gradingResult && Array.isArray(saved?.failedAssertions)
      ? saved.failedAssertions.filter((label: unknown) => typeof label === 'string')
      : [];
  return {
    failedGrade: result?.gradingResult?.pass === false || savedAssertions.length > 0,
    failedAssertions: [
      ...new Set([...getFailedAssertionLabels(result?.gradingResult), ...savedAssertions]),
    ],
    pluginId: (getRedteamPluginId(metadata) ?? saved?.pluginId) as unknown,
    severity: (metadata?.severity ?? saved?.severity) as unknown,
    strategyId: (metadata?.strategyId ?? saved?.strategyId) as unknown,
  };
}

function projectEvalResult(result: EvalResult | EvaluateResult, includeSarifFields: boolean) {
  // SARIF needs the original identity even when export strips variables or metadata.
  const stored = result.metadata?.__promptfoo;
  const needsSarifFields = includeSarifFields && !result.success;
  const testAssertionsHash =
    needsSarifFields && result.testCase?.assert
      ? getInputHash(stored?.testAssertionsHash, getAssertionsIdentity(result.testCase.assert))
      : undefined;
  // Version 2 rows have no test case and keep their variables on the result.
  const vars = result.testCase || !('vars' in result) ? result.testCase?.vars : result.vars;
  const testVarsHash = needsSarifFields
    ? // Export can remove an empty object, so it is the same as absent variables.
      getInputHash(stored?.testVarsHash, vars && Object.keys(vars).length > 0 ? vars : null)
    : undefined;
  const options = needsSarifFields ? getTestOptionsIdentity(result.testCase?.options) : undefined;
  const testOptionsHash =
    needsSarifFields && (options || typeof stored?.testOptionsHash === 'string')
      ? getInputHash(stored?.testOptionsHash, options)
      : undefined;
  const providerOutputHash =
    needsSarifFields &&
    (typeof stored?.providerOutputHash === 'string' ||
      result.testCase?.providerOutput !== undefined)
      ? getInputHash(stored?.providerOutputHash, result.testCase?.providerOutput)
      : undefined;
  const metadata = needsSarifFields ? result.testCase?.metadata : undefined;
  const saved = needsSarifFields ? stored : undefined;
  const classification = getClassification(needsSarifFields ? result : undefined);
  const providerConfigHash = needsSarifFields ? getProviderConfigHash(result) : undefined;
  const projected = 'toEvaluateResult' in result ? result.toEvaluateResult() : result;

  return {
    description: projected.description,
    error: projected.error,
    failureReason: projected.failureReason,
    gradingResult: projected.gradingResult,
    latencyMs: projected.latencyMs,
    prompt: projected.prompt,
    promptId: projected.promptId,
    promptHash: needsSarifFields ? getPromptIdentity(result.prompt).hash : undefined,
    promptExportHash: needsSarifFields ? stored?.promptExportHash : undefined,
    testAssertionsHash,
    testScorerHash: needsSarifFields ? stored?.testScorerHash : undefined,
    testVarsHash,
    conversationIdHash: metadata?.conversationId
      ? hashConversationId(metadata.conversationId)
      : saved?.conversationIdHash,
    graderOptionsHash: saved?.graderOptionsHash,
    redteamGradingHash: saved?.redteamGradingHash,
    registerInputsHash: saved?.registerInputsHash,
    conversationInputsHash: needsSarifFields ? stored?.conversationInputsHash : undefined,
    testOptionsHash,
    providerOutputHash,
    classification,
    promptIdx: projected.promptIdx,
    provider: projected.provider,
    providerConfigHash,
    rowProviderHash: needsSarifFields ? stored?.rowProviderHash : undefined,
    score: projected.score,
    success: projected.success,
    testCase: projected.testCase,
    testIdx: projected.testIdx,
  };
}

export async function* iterateProjectedEvalResults(
  evalRecord: Eval,
  { includeSarifFields = false } = {},
): AsyncGenerator<ProjectedEvalResult> {
  const usesOldResults = evalRecord.useOldResults();
  if (usesOldResults || !evalRecord.persisted) {
    const results = usesOldResults ? await evalRecord.getResults() : evalRecord.results;
    for (const result of results) {
      yield projectEvalResult(result, includeSarifFields);
    }
    return;
  }

  for await (const batchResults of evalRecord.fetchResultsBatched()) {
    for (const result of batchResults) {
      yield projectEvalResult(result, includeSarifFields);
    }
  }
}

async function buildJunitSuites(evalRecord: Eval): Promise<JunitSuite[]> {
  const suites = new Map<
    string,
    JunitSuite & { providerKey: string; rawName: string; promptIdx: number }
  >();
  const providersByDisplayName = new Map<string, Set<string>>();

  for await (const result of iterateProjectedEvalResults(evalRecord)) {
    const { provider } = result;
    const providerKey = JSON.stringify([provider.id ?? '', provider.label ?? '']);
    const key = JSON.stringify([providerKey, result.promptIdx]);
    let suite = suites.get(key);
    if (!suite) {
      const rawName = provider.label || provider.id || '';
      const displayName = normalizeInlineText(rawName, 'unknown provider');
      const providers = providersByDisplayName.get(displayName) ?? new Set<string>();
      providers.add(providerKey);
      providersByDisplayName.set(displayName, providers);
      suite = {
        providerKey,
        rawName,
        promptIdx: result.promptIdx,
        // The prompt ordinal and any collision suffix are added after grouping the results.
        displayName,
        errors: 0,
        failures: 0,
        testcases: [],
        timeMs: 0,
      };
      suites.set(key, suite);
    }

    suite.testcases.push({
      testcase: buildJunitTestCase(result),
      testIdx: result.testIdx,
    });
    suite.timeMs += nonnegativeDurationMs(result.latencyMs);
    if (!result.success) {
      if (result.failureReason === ResultFailureReason.ASSERT) {
        suite.failures += 1;
      } else {
        suite.errors += 1;
      }
    }
  }

  // Finalize names after collecting collisions, without reading stored results again.
  const promptCountsByProvider = new Map<string, number>();
  const orderedSuites = [...suites.values()].sort((a, b) => a.promptIdx - b.promptIdx);
  for (const suite of orderedSuites) {
    const baseName = suite.displayName;
    const collision = (providersByDisplayName.get(baseName)?.size ?? 0) > 1;
    const suffix =
      collision || suite.rawName.search(INVALID_XML_CHARACTERS) !== -1
        ? ` (${sha256(suite.providerKey).slice(0, 16)})`
        : '';
    const providerName = truncateText(baseName, MAX_JUNIT_NAME_LENGTH - suffix.length);
    const ordinal = (promptCountsByProvider.get(suite.providerKey) ?? 0) + 1;
    promptCountsByProvider.set(suite.providerKey, ordinal);
    suite.displayName = `[${providerName}] prompt ${ordinal}${suffix}`;
    for (const { testcase } of suite.testcases) {
      testcase['@_classname'] = suite.displayName;
    }
  }

  return orderedSuites;
}

function buildJunitTestCase(result: ProjectedEvalResult) {
  const testcase: Record<string, unknown> = {
    '@_name': getTestCaseName(result),
    '@_time': formatDurationSeconds(result.latencyMs),
  };

  if (!result.success) {
    if (result.failureReason === ResultFailureReason.ASSERT) {
      testcase.failure = {
        '#text': getFailureDetails(result),
        '@_message': JUNIT_ASSERTION_FAILURE_MESSAGE,
        '@_type': 'assertion',
      };
    } else {
      testcase.error = {
        '#text': `Reason: ${JUNIT_EVALUATION_ERROR_MESSAGE}`,
        '@_message': JUNIT_EVALUATION_ERROR_MESSAGE,
        '@_type': 'error',
      };
    }
  }

  return testcase;
}

export async function createJunitXml(evalRecord: Eval): Promise<string> {
  const suites = await buildJunitSuites(evalRecord);
  const tests = suites.reduce((sum, suite) => sum + suite.testcases.length, 0);
  const failures = suites.reduce((sum, suite) => sum + suite.failures, 0);
  const errors = suites.reduce((sum, suite) => sum + suite.errors, 0);
  const totalTimeMs = suites.reduce((sum, suite) => sum + suite.timeMs, 0);
  const timestamp = getEvaluationTimestamp(evalRecord);

  const xmlBuilder = new XMLBuilder({
    format: true,
    ignoreAttributes: false,
    indentBy: '  ',
  });

  const xml = xmlBuilder.build({
    '?xml': {
      '@_version': '1.0',
      '@_encoding': 'UTF-8',
    },
    testsuites: {
      '@_errors': errors,
      '@_failures': failures,
      '@_name': 'promptfoo',
      '@_skipped': 0,
      '@_tests': tests,
      '@_time': formatDurationSeconds(totalTimeMs),
      testsuite: suites.map((suite) => ({
        '@_errors': suite.errors,
        '@_failures': suite.failures,
        '@_name': suite.displayName,
        '@_skipped': 0,
        '@_tests': suite.testcases.length,
        '@_time': formatDurationSeconds(suite.timeMs),
        ...(timestamp ? { '@_timestamp': timestamp } : {}),
        testcase: suite.testcases
          .sort((a, b) => a.testIdx - b.testIdx)
          .map(({ testcase }) => testcase),
      })),
    },
  });

  return xml.replace(INVALID_XML_CHARACTERS, '');
}

export async function writeJunitXmlOutput(outputPath: string, evalRecord: Eval): Promise<void> {
  await fsPromises.writeFile(outputPath, await createJunitXml(evalRecord));
}
