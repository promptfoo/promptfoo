import * as fsPromises from 'fs/promises';
import * as path from 'path';

import { globSync, hasMagic } from 'glob/raw';
import { VERSION } from '../constants';
import {
  displayNameOverrides,
  riskCategorySeverityMap,
  Severity,
  SeveritySchema,
  subCategoryDescriptions,
} from '../redteam/constants/metadata';
import { ResultFailureReason } from '../types';
import { sha256 } from './createHash';
import { getPromptIdentity, stableStringify } from './json';
import { iterateProjectedEvalResults, type ProjectedEvalResult } from './junit';
import { sanitizeProviderIdForLog } from './provider';

import type Eval from '../models/eval';

const SARIF_SCHEMA_URL = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
const TOOL_INFORMATION_URI = 'https://www.promptfoo.dev/docs/configuration/outputs/';
const REDTEAM_RULE_PREFIX = 'promptfoo/redteam/';
const ASSERTION_RULE_PREFIX = 'promptfoo/assertion/';
const EVAL_ERROR_RULE_ID = 'promptfoo/eval-error';
const MAX_SARIF_TEXT_LENGTH = 512;
const PROVIDER_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

type SarifLevel = 'error' | 'warning' | 'note';

interface SarifReportingDescriptor {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription?: { text: string };
  defaultConfiguration: { level: SarifLevel };
  help: { text: string };
  properties: {
    tags: string[];
    'security-severity'?: string;
  };
}

interface SarifResult {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  locations?: Array<{
    physicalLocation: { artifactLocation: { uri: string } };
    logicalLocations: Array<{ fullyQualifiedName: string }>;
  }>;
  partialFingerprints: { promptfooResultHash: string };
  properties: {
    provider: string;
    promptIdx: number;
    testIdx: number;
    score: number;
    severity?: Severity;
    pluginId?: string;
    strategyId?: string;
    failedAssertions?: string[];
  };
}

interface SarifLog {
  $schema: string;
  version: string;
  runs: Array<{
    tool: {
      driver: {
        name: string;
        informationUri: string;
        semanticVersion?: string;
        rules: SarifReportingDescriptor[];
      };
    };
    results: SarifResult[];
  }>;
}

interface SarifOutputOptions {
  /** Config file the results are anchored to. GitHub code scanning only shows results with a location. */
  configPath?: string;
}

// GitHub code scanning reads `security-severity` as a CVSS-style score:
// >= 9.0 critical, 7.0-8.9 high, 4.0-6.9 medium, 0.1-3.9 low.
const SECURITY_SEVERITY_SCORES: Partial<Record<Severity, string>> = {
  [Severity.Critical]: '9.5',
  [Severity.High]: '8.0',
  [Severity.Medium]: '5.5',
  [Severity.Low]: '2.0',
};

function truncateText(value: string): string {
  const singleLine = value.replace(/\s+/g, ' ').trim();
  return singleLine.length <= MAX_SARIF_TEXT_LENGTH
    ? singleLine
    : `${singleLine.slice(0, MAX_SARIF_TEXT_LENGTH - 3)}...`;
}

function toSarifLevel(severity: Severity): SarifLevel {
  switch (severity) {
    case Severity.Critical:
    case Severity.High:
      return 'error';
    case Severity.Medium:
      return 'warning';
    default:
      return 'note';
  }
}

function toArtifactUri(filePath: string): string {
  // GitHub resolves relative URIs against the repository root, which is the working
  // directory in CI. Encode each segment but keep the '/' separators.
  const relativePath = path.isAbsolute(filePath)
    ? path.relative(process.cwd(), filePath)
    : filePath;
  return relativePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
}

function getMetadataString(
  result: ProjectedEvalResult,
  key: 'pluginId' | 'strategyId',
): string | undefined {
  const value = result.classification[key];
  return typeof value === 'string' && value ? value : undefined;
}

function getPluginEntry<T>(catalog: Readonly<Record<string, T>>, pluginId: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(catalog, pluginId) ? catalog[pluginId] : undefined;
}

function getRedteamSeverity(result: ProjectedEvalResult, pluginId: string): Severity {
  const parsed = SeveritySchema.safeParse(result.classification.severity);
  if (parsed.success) {
    return parsed.data;
  }
  return getPluginEntry(riskCategorySeverityMap, pluginId) ?? Severity.Medium;
}

function sanitizeProviderUrl(url: URL): string {
  // Any path segment can be a capability token. Keep only the endpoint authority
  // without user information, even for providers with nonstandard URL schemes.
  return `${url.protocol}//${url.host}`;
}

function getProviderName(result: ProjectedEvalResult): string {
  const name = result.provider.label || result.provider.id;
  // Webhook URLs can contain credentials in the authority, path, or query.
  if (name?.startsWith('webhook:')) {
    return 'webhook';
  }
  // Executable IDs contain the full command, including any credentials in arguments.
  if (name?.startsWith('exec:')) {
    return 'exec';
  }
  // Parse the entire target first. The URL parser accepts tabs and newlines
  // in HTTP and WebSocket schemes, and spaces in credentials.
  const direct = name && URL.parse(name);
  if (direct && direct.host) {
    return sanitizeProviderUrl(direct);
  }
  // Some providers wrap a target URL in a provider prefix such as a2a:.
  const prefix = name?.trim().match(PROVIDER_PREFIX)?.[0];
  if (prefix) {
    const target = URL.parse(name.trim().slice(prefix.length));
    if (target?.host) {
      return prefix + sanitizeProviderUrl(target);
    }
  }
  // Never display a malformed target as a plain provider ID.
  if (name && /:\/\/|(?:https?|wss?):/i.test(name.replace(/[\t\n\r]/g, ''))) {
    return '[REDACTED]';
  }
  return name ? sanitizeProviderIdForLog(name) : 'unknown provider';
}

/**
 * Identifies a test by its content, not by its row index. `--filter-sample` shuffles the
 * tests and numbers the sample from zero, so the index of a test changes between runs.
 */
function getTestIdentity(result: ProjectedEvalResult): string {
  const description = result.description || result.testCase?.description || '';
  return stableStringify({
    // File readers use these positional labels for otherwise unnamed tests.
    description: /^Row #[1-9]\d*$/.test(description) ? '' : description,
    vars: result.testVarsHash,
    // mergeScenarioTest assigns unnamed scenarios an ID based on their position.
    conversationId: /^__scenario_\d+__$/.test(result.conversationId ?? '')
      ? undefined
      : result.conversationId,
    conversationInputs: result.conversationInputsHash,
    options: result.testOptionsHash,
    providerOutput: result.providerOutputHash,
    rowProvider: result.rowProviderHash,
    assert: result.testAssertionsHash ?? null,
    // The test threshold applies to the combined score of the assertions.
    threshold: result.testCase?.threshold,
    scorer: result.testScorerHash,
    pluginId: getMetadataString(result, 'pluginId') ?? null,
    strategyId: getMetadataString(result, 'strategyId') ?? null,
  });
}

function getTestName(result: ProjectedEvalResult): string {
  const description = result.description || result.testCase?.description;
  const prefix = `test ${result.testIdx + 1}`;
  return description ? `${prefix}: ${truncateText(description)}` : prefix;
}

type Finding = {
  rule: SarifReportingDescriptor;
  severity?: Severity;
  level: SarifLevel;
  summary: string;
  pluginId?: string;
  failedAssertions?: string[];
};

function describeRedteamFinding(result: ProjectedEvalResult, pluginId: string): Finding {
  const severity = getRedteamSeverity(result, pluginId);
  const displayName = getPluginEntry(displayNameOverrides, pluginId) ?? pluginId;
  const description = getPluginEntry(subCategoryDescriptions, pluginId);
  const securitySeverity = SECURITY_SEVERITY_SCORES[severity];
  return {
    rule: {
      id: `${REDTEAM_RULE_PREFIX}${pluginId}`,
      name: displayName,
      shortDescription: { text: `Red team: ${displayName}` },
      ...(description ? { fullDescription: { text: description } } : {}),
      defaultConfiguration: { level: toSarifLevel(severity) },
      help: {
        text: 'Open the eval in the promptfoo viewer to see the attack, the response, and the grader reasoning.',
      },
      properties: {
        tags: ['security', 'llm-security', 'redteam'],
        ...(securitySeverity ? { 'security-severity': securitySeverity } : {}),
      },
    },
    severity,
    level: toSarifLevel(severity),
    summary: `${displayName} (${severity})`,
    pluginId,
  };
}

function describeAssertionFinding(result: ProjectedEvalResult): Finding {
  // Flattened assertion sets can put an unlabeled aggregate before the failed checks.
  const labels = result.classification.failedAssertions;
  const concrete = labels.filter((label) => label !== 'assertion');
  const failedAssertions = concrete.length > 0 ? concrete : labels;
  const primary = failedAssertions[0] ?? 'assertion';
  return {
    rule: {
      id: `${ASSERTION_RULE_PREFIX}${primary}`,
      name: primary,
      shortDescription: { text: `Assertion failed: ${primary}` },
      defaultConfiguration: { level: 'error' },
      help: {
        text: 'Open the eval in the promptfoo viewer to see the output and the assertion results.',
      },
      properties: { tags: ['promptfoo', 'assertion'] },
    },
    level: 'error',
    summary:
      failedAssertions.length > 0
        ? `failed assertions: ${failedAssertions.join(', ')}`
        : 'assertion failed',
    failedAssertions,
  };
}

const EVAL_ERROR_RULE: SarifReportingDescriptor = {
  id: EVAL_ERROR_RULE_ID,
  name: 'Evaluation error',
  shortDescription: { text: 'The test could not be evaluated' },
  defaultConfiguration: { level: 'warning' },
  help: {
    text: 'The provider call or grading raised an error, so the test has no verdict. Check the eval logs, then rerun it with `promptfoo eval --retry-errors`.',
  },
  properties: { tags: ['promptfoo', 'error'] },
};

function describeFinding(result: ProjectedEvalResult): Finding {
  if (
    result.failureReason === ResultFailureReason.ERROR ||
    (result.failureReason !== ResultFailureReason.ASSERT && !result.classification.failedGrade)
  ) {
    return { rule: EVAL_ERROR_RULE, level: 'warning', summary: 'evaluation error' };
  }
  const pluginId = getMetadataString(result, 'pluginId');
  return pluginId ? describeRedteamFinding(result, pluginId) : describeAssertionFinding(result);
}

function mergeRule(rules: Map<string, SarifReportingDescriptor>, finding: Finding): void {
  const existing = rules.get(finding.rule.id);
  if (!existing) {
    rules.set(finding.rule.id, finding.rule);
    return;
  }
  // A plugin can carry a per-row severity override; keep the rule at its most severe level.
  const existingScore = Number(existing.properties['security-severity'] ?? 0);
  const newScore = Number(finding.rule.properties['security-severity'] ?? 0);
  if (newScore > existingScore) {
    rules.set(finding.rule.id, finding.rule);
  }
}

/**
 * Builds a SARIF 2.1.0 log from the failed and errored rows of an eval, for upload to
 * GitHub code scanning or other SARIF consumers. Passing rows are left out. Prompts,
 * vars, outputs, and grader reasons are never copied into the log.
 */
export async function createSarifLog(
  evalRecord: Eval,
  options: SarifOutputOptions = {},
): Promise<SarifLog> {
  if (evalRecord.hasIncompleteResults) {
    throw new Error('Cannot write SARIF because the evaluation results are incomplete.');
  }
  const rules = new Map<string, SarifReportingDescriptor>();
  const results: SarifResult[] = [];
  // Use the column to look up the original prompt, never as part of its identity.
  const promptIdentities = evalRecord.getPrompts().map(getPromptIdentity);
  const configUri = options.configPath ? toArtifactUri(options.configPath) : undefined;

  for await (const result of iterateProjectedEvalResults(evalRecord, {
    includeSarifFields: true,
  })) {
    if (result.success) {
      continue;
    }
    const authoredPrompt = promptIdentities[result.promptIdx];
    const finding = describeFinding(result);
    mergeRule(rules, finding);

    const providerName = getProviderName(result);
    const testName = getTestName(result);
    const promptName = `prompt ${result.promptIdx + 1}`;
    const strategyId = getMetadataString(result, 'strategyId');

    results.push({
      ruleId: finding.rule.id,
      level: finding.level,
      message: {
        text: `[${truncateText(providerName)}] ${promptName}, ${testName}: ${finding.summary}`,
      },
      // Without a config path there is no physical location, and GitHub code scanning
      // would not show the result anyway, so the location is left out.
      ...(configUri
        ? {
            locations: [
              {
                physicalLocation: { artifactLocation: { uri: configUri } },
                logicalLocations: [
                  {
                    fullyQualifiedName: `${truncateText(providerName)}/${promptName}/test ${result.testIdx + 1}`,
                  },
                ],
              },
            ],
          }
        : {}),
      partialFingerprints: {
        // Stable across reruns of the same suite, so GitHub updates the existing alert
        // instead of opening a new one.
        promptfooResultHash: sha256(
          JSON.stringify([
            result.provider.id ?? '',
            result.provider.label ?? '',
            ...(result.providerConfigHash ? [result.providerConfigHash] : []),
            authoredPrompt?.id ?? (result.promptId || getPromptIdentity(result.prompt).id),
            authoredPrompt?.hash ?? result.promptHash,
            getTestIdentity(result),
            finding.rule.id,
            ...(result.promptExportHash ? [result.promptExportHash] : []),
          ]),
        ),
      },
      properties: {
        provider: providerName,
        promptIdx: result.promptIdx,
        testIdx: result.testIdx,
        score: result.score,
        ...(finding.severity ? { severity: finding.severity } : {}),
        ...(finding.pluginId ? { pluginId: finding.pluginId } : {}),
        ...(strategyId ? { strategyId } : {}),
        ...(finding.failedAssertions?.length ? { failedAssertions: finding.failedAssertions } : {}),
      },
    });
  }

  const driver: SarifLog['runs'][number]['tool']['driver'] = {
    name: 'promptfoo',
    informationUri: TOOL_INFORMATION_URI,
    rules: [...rules.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
  // Leave out the dev fallback version; it would be misleading in code scanning.
  if (VERSION && VERSION !== '0.0.0-development') {
    driver.semanticVersion = VERSION;
  }

  return {
    $schema: SARIF_SCHEMA_URL,
    version: SARIF_VERSION,
    runs: [
      {
        tool: { driver },
        results,
      },
    ],
  };
}

export async function writeSarifOutput(
  outputPath: string,
  evalRecord: Eval,
  options: SarifOutputOptions = {},
): Promise<void> {
  const log = await createSarifLog(evalRecord, options);
  await fsPromises.writeFile(outputPath, `${JSON.stringify(log, null, 2)}\n`);
}

/**
 * Returns the config file that SARIF results point at. A `-c` glob such as
 * `evals/*.yaml` is expanded the same way as config loading does, so the
 * results point at a real file and not at the pattern.
 */
export function resolveReportConfigPath(configPaths: string[]): string | undefined {
  const [configPath] = configPaths.filter(Boolean);
  if (!configPath || !hasMagic(configPath, { windowsPathsNoEscape: true, magicalBraces: true })) {
    return configPath;
  }
  const [firstMatch] = globSync(path.resolve(process.cwd(), configPath), {
    windowsPathsNoEscape: true,
  }).sort();
  return firstMatch ? path.relative(process.cwd(), firstMatch) : configPath;
}
