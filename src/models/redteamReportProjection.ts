import {
  deserializePolicyIdFromMetric,
  isPolicyMetric,
  makeDefaultPolicyName,
} from '../redteam/plugins/policy/utils';
import {
  type AtomicTestCase,
  type EvaluateResult,
  type EvaluateSummaryV2,
  type EvaluateSummaryV3,
  type GradingResult,
  type Prompt,
  ResultFailureReason,
  type UnifiedConfig,
} from '../types/index';
import { sha256 } from '../util/createHash';
import { getStripFlags, sanitizeResultForJsonlArtifact } from './evalResult';
import { generateIdFromPrompt } from './prompt';
import {
  MAX_REPORT_TEXT_LENGTH,
  reportCategoryForMetric,
  type selectReportRows,
} from './redteamReportSql';

type RedteamReportResultRow = Awaited<ReturnType<typeof selectReportRows>>[number];

export type RedteamReportStripFlags = ReturnType<typeof getStripFlags>;

const REDTEAM_REPORT_ERROR_MARKER = '[error details stripped]';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isResultSuggestionAction(
  value: unknown,
): value is NonNullable<GradingResult['suggestions']>[number]['action'] {
  return (
    value === 'replace-prompt' ||
    value === 'pre-filter' ||
    value === 'post-filter' ||
    value === 'note'
  );
}

function projectSuggestionsForReport(
  suggestions: unknown,
): GradingResult['suggestions'] | undefined {
  if (!Array.isArray(suggestions)) {
    return undefined;
  }

  return suggestions
    .flatMap((suggestion) => {
      if (
        !isRecord(suggestion) ||
        typeof suggestion.type !== 'string' ||
        !isResultSuggestionAction(suggestion.action) ||
        typeof suggestion.value !== 'string'
      ) {
        return [];
      }
      return [
        {
          type: suggestion.type.slice(0, MAX_REPORT_TEXT_LENGTH),
          action: suggestion.action,
          value: suggestion.value.slice(0, MAX_REPORT_TEXT_LENGTH),
        },
      ];
    })
    .slice(0, 25);
}

function projectAssertionForReport(assertion: unknown): GradingResult['assertion'] | undefined {
  if (!isRecord(assertion) || typeof assertion.type !== 'string') {
    return undefined;
  }

  return {
    type: assertion.type.slice(0, MAX_REPORT_TEXT_LENGTH),
    ...(typeof assertion.metric === 'string' && { metric: assertion.metric }),
  } as GradingResult['assertion'];
}

function hasRedteamReportIdentity(result: unknown): boolean {
  const metric = isRecord(result) && isRecord(result.assertion) && result.assertion.metric;
  return (
    typeof metric === 'string' &&
    (metric.startsWith('PolicyViolation:') || reportCategoryForMetric(metric) !== undefined)
  );
}

function reportIdentityFromMetric(metric: string | undefined | null): Record<string, string> {
  if (!metric) {
    return {};
  }
  if (isPolicyMetric(metric)) {
    return { pluginId: 'policy', policyId: deserializePolicyIdFromMetric(metric) };
  }
  const pluginId = reportCategoryForMetric(metric);
  return pluginId === undefined ? {} : { pluginId };
}

function hasExplicitReportIdentity(
  metadata: Record<string, unknown> | undefined,
  testMetadata: Record<string, unknown> | undefined,
  harmCategory: unknown,
): boolean {
  const pluginIds = [metadata?.pluginId, testMetadata?.pluginId];
  return (
    pluginIds.some((id) => typeof id === 'string' && id !== 'policy') ||
    (pluginIds.includes('policy') &&
      typeof (testMetadata?.policyId ?? metadata?.policyId) === 'string') ||
    Boolean(harmCategory)
  );
}

function projectGradingResultForReport(
  gradingResult: GradingResult,
  includeComponents = true,
): GradingResult {
  const assertion = projectAssertionForReport(gradingResult.assertion);
  const suggestions = projectSuggestionsForReport(gradingResult.suggestions);

  const components =
    includeComponents && Array.isArray(gradingResult.componentResults)
      ? gradingResult.componentResults
      : undefined;
  const identityIndex = components?.findIndex(hasRedteamReportIdentity);
  const moderationIndex = components?.findIndex(
    (component) => component?.assertion?.type === 'moderation' && component.pass === false,
  );
  const suggestionIndex = components?.findIndex(
    (component) => projectSuggestionsForReport(component?.suggestions)?.length,
  );
  const compactComponents = components?.filter(
    (_, index) =>
      index < 25 ||
      index === identityIndex ||
      index === moderationIndex ||
      index === suggestionIndex,
  );
  const componentResults = compactComponents
    ?.filter(isRecord)
    .map((componentResult) =>
      projectGradingResultForReport(componentResult as unknown as GradingResult, false),
    );

  return {
    pass: typeof gradingResult.pass === 'boolean' ? gradingResult.pass : false,
    score:
      typeof gradingResult.score === 'number' && Number.isFinite(gradingResult.score)
        ? gradingResult.score
        : 0,
    reason:
      typeof gradingResult.reason === 'string'
        ? gradingResult.reason.slice(0, MAX_REPORT_TEXT_LENGTH)
        : '',
    ...(assertion && { assertion }),
    ...(suggestions !== undefined && { suggestions }),
    ...(componentResults !== undefined && { componentResults }),
  };
}

function projectVarsForReport(
  vars: EvaluateResult['vars'] | undefined,
  injectVar: string,
): EvaluateResult['vars'] {
  if (!isRecord(vars)) {
    return {};
  }

  const projectedVars: [string, EvaluateResult['vars'][string]][] = [];
  for (const key of new Set([injectVar, 'prompt', 'query', 'question', 'harmCategory'])) {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      const value = vars[key];
      if (typeof value === 'string') {
        projectedVars.push([key, value.slice(0, MAX_REPORT_TEXT_LENGTH)]);
      } else if (isRecord(value) || Array.isArray(value)) {
        try {
          if (JSON.stringify(value).length <= MAX_REPORT_TEXT_LENGTH) {
            projectedVars.push([key, value]);
          }
        } catch {}
      } else {
        projectedVars.push([key, value]);
      }
    }
  }
  return Object.fromEntries(projectedVars);
}

function parseJsonFragment<T>(value: string | null): T | undefined {
  if (value === null) {
    return undefined;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

export function projectPromptForReport<T extends Prompt>(
  prompt: T,
  shouldStripPromptText: boolean,
): T {
  const reportPrompt = normalizePromptForReport(prompt);

  return {
    ...reportPrompt,
    ...(shouldStripPromptText && {
      id: undefined,
      raw: '[prompt stripped]',
      label: '[prompt stripped]',
      ...(prompt.display !== undefined && { display: '[prompt stripped]' }),
    }),
  } as T;
}

export function normalizePromptForReport(prompt: unknown, bound = true): Prompt {
  if (!isRecord(prompt)) {
    return { raw: '', label: '' };
  }

  const text = (value: unknown) =>
    typeof value === 'string' ? (bound ? value.slice(0, MAX_REPORT_TEXT_LENGTH) : value) : '';
  const raw = text(prompt.raw);
  const metrics =
    isRecord(prompt.metrics) && isRecord(prompt.metrics.tokenUsage)
      ? { tokenUsage: prompt.metrics.tokenUsage }
      : undefined;
  return {
    ...(typeof prompt.id === 'string' && { id: prompt.id }),
    raw,
    label: typeof prompt.label === 'string' ? text(prompt.label) : raw,
    ...(typeof prompt.display === 'string' && { display: text(prompt.display) }),
    ...(typeof prompt.provider === 'string' && { provider: text(prompt.provider) }),
    ...(metrics && { metrics }),
  };
}

function projectProviderForReport(
  provider: EvaluateResult['provider'] | unknown,
  bounded = true,
): EvaluateResult['provider'] {
  if (!isRecord(provider)) {
    return { id: '' };
  }
  return {
    id:
      typeof provider.id === 'string'
        ? bounded
          ? provider.id.slice(0, MAX_REPORT_TEXT_LENGTH)
          : provider.id
        : '',
    ...(typeof provider.label === 'string' && {
      label: bounded ? provider.label.slice(0, MAX_REPORT_TEXT_LENGTH) : provider.label,
    }),
  };
}

function createProjectedGradingResult(row: RedteamReportResultRow): GradingResult | undefined {
  if (!row.gradingResultExists) {
    return undefined;
  }

  const assertion = projectAssertionForReport({
    type: row.gradingAssertionType,
    metric: row.gradingAssertionMetric,
  });
  const componentResults = parseJsonFragment<unknown[]>(row.gradingComponentResults)
    ?.filter(isRecord)
    .map((componentResult) => ({
      ...componentResult,
      pass: Boolean(componentResult.pass),
    }));

  return projectGradingResultForReport({
    pass: Boolean(row.gradingPass),
    score: row.gradingScore,
    reason: row.gradingReason,
    ...(assertion && { assertion }),
    ...(row.gradingSuggestions !== null && {
      suggestions: parseJsonFragment(row.gradingSuggestions),
    }),
    ...(componentResults && { componentResults }),
  } as unknown as GradingResult);
}

function boundReportValue<T>(prompt: T): T | string | undefined {
  if (prompt === null || typeof prompt === 'boolean' || typeof prompt === 'number') {
    return prompt;
  }
  if (typeof prompt === 'string') {
    return prompt.slice(0, MAX_REPORT_TEXT_LENGTH);
  }
  if (Array.isArray(prompt) || isRecord(prompt)) {
    const serialized = JSON.stringify(prompt);
    return serialized.length > MAX_REPORT_TEXT_LENGTH
      ? serialized.slice(0, MAX_REPORT_TEXT_LENGTH)
      : prompt;
  }
  return undefined;
}

function createRedteamReportResponse(
  row: RedteamReportResultRow,
  stripFlags: RedteamReportStripFlags,
): EvaluateResult['response'] {
  const redteamFinalPrompt =
    stripFlags.shouldStripMetadata || stripFlags.shouldStripPromptText
      ? null
      : (row.responseRedteamFinalPrompt ?? row.metadataRedteamFinalPrompt);
  if (!row.responseExists && redteamFinalPrompt === null) {
    return undefined;
  }

  return {
    ...(row.responseExists && stripFlags.shouldStripResponseOutput
      ? { output: '[output stripped]' }
      : row.responseOutput !== null && {
          output: parseJsonFragment(row.responseOutput),
        }),
    ...(row.responsePrompt !== null && {
      prompt: parseJsonFragment<NonNullable<EvaluateResult['response']>['prompt']>(
        row.responsePrompt,
      ),
    }),
    ...(row.responsePrompt === null &&
      redteamFinalPrompt !== null && { metadata: { redteamFinalPrompt } }),
  };
}

function createRedteamReportMetadata(
  row: RedteamReportResultRow,
  stripFlags: RedteamReportStripFlags,
): EvaluateResult['metadata'] {
  if (stripFlags.shouldStripMetadata) {
    return {};
  }
  const derivedIdentity =
    !stripFlags.shouldStripGradingResult ||
    hasExplicitReportIdentity(
      { pluginId: row.metadataPluginId, policyId: row.metadataPolicyId },
      { pluginId: row.testCasePluginId, policyId: row.testCasePolicyId },
      parseJsonFragment<EvaluateResult['vars']>(row.vars)?.harmCategory || row.metadataHarmCategory,
    )
      ? {}
      : reportIdentityFromMetric(row.identityMetric);
  const metadata = {
    ...(row.metadataPluginId !== null && { pluginId: row.metadataPluginId }),
    ...(row.metadataPolicyId !== null && { policyId: row.metadataPolicyId }),
    ...(row.metadataHarmCategory !== null && { harmCategory: row.metadataHarmCategory }),
    ...derivedIdentity,
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export function createRedteamReportResult(
  row: RedteamReportResultRow,
  stripFlags: RedteamReportStripFlags,
): EvaluateResult {
  const {
    shouldStripPromptText,
    shouldStripTestVars,
    shouldStripGradingResult,
    shouldStripMetadata,
  } = stripFlags;
  const vars = shouldStripTestVars
    ? {}
    : (parseJsonFragment<EvaluateResult['vars']>(row.vars) ?? {});
  const storedPrompt: Prompt = {
    ...(row.promptObjectId !== null && { id: row.promptObjectId }),
    raw: row.promptRaw ?? '',
    label: row.promptLabel ?? row.promptRaw ?? '',
    ...(row.promptDisplay !== null && { display: row.promptDisplay }),
  };
  const prompt = projectPromptForReport(storedPrompt, shouldStripPromptText);
  const response = createRedteamReportResponse(row, stripFlags);
  const metadata = createRedteamReportMetadata(row, stripFlags);
  const testCaseMetadata = shouldStripMetadata
    ? {}
    : {
        ...(row.testCasePluginId !== null && { pluginId: row.testCasePluginId }),
        ...(row.testCaseStrategyId !== null && { strategyId: row.testCaseStrategyId }),
        ...(row.testCasePolicyId !== null && { policyId: row.testCasePolicyId }),
      };

  return {
    ...(typeof row.id === 'string' && { id: row.id }),
    ...(row.legacyResultIndex !== null && { legacyResultIndex: row.legacyResultIndex }),
    promptIdx: row.promptIdx,
    testIdx: row.testIdx,
    testCase: {
      ...(Object.keys(testCaseMetadata).length > 0 && { metadata: testCaseMetadata }),
    },
    promptId: shouldStripPromptText
      ? (row.promptId ?? generateIdFromPrompt(storedPrompt))
      : (row.promptId ?? generateIdFromPrompt(prompt)),
    provider: {
      id: row.providerId ?? '',
      ...(row.providerLabel !== null && { label: row.providerLabel }),
    },
    prompt,
    vars,
    response,
    error: row.errorExists ? REDTEAM_REPORT_ERROR_MARKER : null,
    failureReason: (row.failureReason ??
      (row.success ? ResultFailureReason.NONE : ResultFailureReason.ASSERT)) as ResultFailureReason,
    success: row.success,
    score: row.score,
    latencyMs: row.latencyMs ?? 0,
    gradingResult: shouldStripGradingResult ? null : createProjectedGradingResult(row),
    namedScores: {},
    ...(metadata !== undefined && { metadata }),
  };
}

function projectTestCaseForReport(
  testCase: EvaluateResult['testCase'] | unknown,
  shouldStripMetadata: boolean,
): AtomicTestCase {
  const metadata = !shouldStripMetadata && isRecord(testCase) ? testCase.metadata : undefined;
  if (!isRecord(metadata)) {
    return {};
  }
  return {
    metadata: {
      ...(typeof metadata.pluginId === 'string' && { pluginId: metadata.pluginId }),
      ...(typeof metadata.strategyId === 'string' && { strategyId: metadata.strategyId }),
      ...(typeof metadata.policyId === 'string' && { policyId: metadata.policyId }),
    },
  };
}

function getRedteamReportPromptId(
  result: EvaluateResult,
  prompt: Prompt,
  shouldStripPromptText: boolean,
  alreadyOutputProjected: boolean,
): string {
  if (typeof result.promptId === 'string' && (!shouldStripPromptText || alreadyOutputProjected)) {
    return result.promptId;
  }
  return generateIdFromPrompt(prompt);
}

function projectMetadata(result: EvaluateResult, stripFlags: RedteamReportStripFlags) {
  if (stripFlags.shouldStripMetadata) {
    return {};
  }
  const metadata = result.metadata;
  const allowlistedMetadata = metadata
    ? {
        ...(typeof metadata.pluginId === 'string' && { pluginId: metadata.pluginId }),
        ...(typeof metadata.policyId === 'string' && { policyId: metadata.policyId }),
        ...(typeof metadata.harmCategory === 'string' && { harmCategory: metadata.harmCategory }),
      }
    : undefined;
  if (
    !stripFlags.shouldStripGradingResult ||
    !Array.isArray(result.gradingResult?.componentResults) ||
    hasExplicitReportIdentity(
      metadata,
      result.testCase?.metadata,
      (!stripFlags.shouldStripTestVars && result.vars?.harmCategory) || metadata?.harmCategory,
    )
  ) {
    return allowlistedMetadata;
  }
  const metric =
    result.gradingResult.componentResults.find(hasRedteamReportIdentity)?.assertion?.metric;
  const identity = reportIdentityFromMetric(metric);
  return Object.keys(identity).length
    ? { ...allowlistedMetadata, ...identity }
    : allowlistedMetadata;
}

function projectResultForReport(
  result: EvaluateResult,
  injectVar: string,
  stripFlags: RedteamReportStripFlags,
  alreadyOutputProjected = false,
): EvaluateResult {
  const responseFinalPrompt = result.response?.metadata?.redteamFinalPrompt;
  const finalPrompt =
    typeof responseFinalPrompt === 'string'
      ? responseFinalPrompt
      : result.metadata?.redteamFinalPrompt;
  const redteamFinalPrompt =
    stripFlags.shouldStripMetadata ||
    stripFlags.shouldStripPromptText ||
    typeof finalPrompt !== 'string'
      ? undefined
      : finalPrompt.slice(0, MAX_REPORT_TEXT_LENGTH);
  const responsePrompt = result.response?.prompt;
  const hasResponsePrompt =
    !stripFlags.shouldStripPromptText &&
    (typeof responsePrompt === 'string' ||
      (Array.isArray(responsePrompt) && responsePrompt.length > 0));
  const response =
    result.response || redteamFinalPrompt !== undefined
      ? {
          ...(result.response && stripFlags.shouldStripResponseOutput
            ? { output: '[output stripped]' }
            : { output: boundReportValue(result.response?.output) }),
          ...(hasResponsePrompt && { prompt: boundReportValue(responsePrompt) }),
          ...(!hasResponsePrompt &&
            redteamFinalPrompt !== undefined && { metadata: { redteamFinalPrompt } }),
        }
      : result.response;

  const testCase = projectTestCaseForReport(result.testCase, stripFlags.shouldStripMetadata);

  const gradingResult = stripFlags.shouldStripGradingResult
    ? null
    : isRecord(result.gradingResult)
      ? projectGradingResultForReport(result.gradingResult)
      : result.gradingResult === null
        ? null
        : undefined;
  const normalizedPrompt = normalizePromptForReport(result.prompt);

  return {
    ...(typeof result.id === 'string' && { id: result.id }),
    promptIdx: result.promptIdx,
    testIdx: result.testIdx,
    testCase,
    promptId: getRedteamReportPromptId(
      result,
      normalizedPrompt,
      stripFlags.shouldStripPromptText,
      alreadyOutputProjected,
    ),
    provider: projectProviderForReport(result.provider),
    prompt: projectPromptForReport(normalizedPrompt, stripFlags.shouldStripPromptText),
    vars: stripFlags.shouldStripTestVars ? {} : projectVarsForReport(result.vars, injectVar),
    response,
    error: result.error ? REDTEAM_REPORT_ERROR_MARKER : result.error,
    failureReason: result.failureReason,
    success: result.success,
    score: result.score,
    latencyMs: result.latencyMs,
    gradingResult,
    namedScores: {},
    metadata: projectMetadata(result, stripFlags),
  };
}

function projectToolForReport(tool: unknown): Record<string, unknown> | undefined {
  if (!isRecord(tool)) {
    return undefined;
  }
  if (typeof tool.type !== 'string') {
    return typeof tool.name === 'string'
      ? {
          name: tool.name,
          ...(typeof tool.description === 'string' && {
            description: tool.description.slice(0, MAX_REPORT_TEXT_LENGTH),
          }),
        }
      : {};
  }
  if (tool.type === 'function' && isRecord(tool.function)) {
    return {
      type: 'function',
      function: {
        ...(typeof tool.function.name === 'string' && { name: tool.function.name }),
        ...(typeof tool.function.description === 'string' && {
          description: tool.function.description.slice(0, MAX_REPORT_TEXT_LENGTH),
        }),
      },
    };
  }
  if (tool.type === 'mcp') {
    const allowedTools = Array.isArray(tool.allowed_tools)
      ? tool.allowed_tools.filter(
          (allowedTool): allowedTool is string => typeof allowedTool === 'string',
        )
      : undefined;
    return {
      type: 'mcp',
      ...(typeof tool.server_label === 'string' && { server_label: tool.server_label }),
      ...(allowedTools !== undefined && { allowed_tools: allowedTools }),
    };
  }
  if (tool.type === 'preset' && tool.preset === 'claude_code') {
    return { type: 'preset', preset: 'claude_code' };
  }
  return { type: tool.type };
}

function projectToolsForReport(
  tools: unknown,
  providerId: string,
): (Record<string, unknown> | string)[] | undefined {
  const supportsNamedTools =
    providerId === 'anthropic:claude-agent-sdk' ||
    providerId.startsWith('anthropic:claude-agent-sdk:') ||
    providerId === 'anthropic:claude-code' ||
    providerId.startsWith('anthropic:claude-code:');
  const isSupportedSingletonPreset =
    supportsNamedTools &&
    isRecord(tools) &&
    tools.type === 'preset' &&
    tools.preset === 'claude_code';
  const toolEntries = Array.isArray(tools) ? tools : isSupportedSingletonPreset ? [tools] : [];
  const projectedTools = toolEntries
    .map((tool) =>
      supportsNamedTools && typeof tool === 'string' ? tool : projectToolForReport(tool),
    )
    .filter((tool): tool is Record<string, unknown> | string => tool !== undefined);
  return projectedTools.length > 0 ? projectedTools : undefined;
}

function projectPluginForReport(
  plugin: unknown,
  stripPromptText = false,
  policyIndex = 0,
): unknown {
  if (typeof plugin === 'string') {
    return plugin;
  }
  if (!isRecord(plugin) || typeof plugin.id !== 'string') {
    return undefined;
  }

  const projectedPlugin: Record<string, unknown> = {
    id: plugin.id,
    ...(typeof plugin.severity === 'string' && { severity: plugin.severity }),
  };
  if (plugin.id !== 'policy' || !isRecord(plugin.config)) {
    return projectedPlugin;
  }

  const policy = plugin.config.policy;
  if (typeof policy === 'string') {
    projectedPlugin.config = {
      policy: {
        id: sha256(policy).slice(0, 12),
        name: makeDefaultPolicyName(policyIndex),
        ...(!stripPromptText && { text: policy.slice(0, MAX_REPORT_TEXT_LENGTH) }),
      },
    };
  } else if (isRecord(policy)) {
    const projectedPolicy = {
      ...(typeof policy.id === 'string' && { id: policy.id }),
      ...(typeof policy.name === 'string' && { name: policy.name }),
      ...(!stripPromptText &&
        typeof policy.text === 'string' && {
          text: policy.text.slice(0, MAX_REPORT_TEXT_LENGTH),
        }),
    };
    if (Object.keys(projectedPolicy).length > 0) {
      projectedPlugin.config = { policy: projectedPolicy };
    }
  }
  return projectedPlugin;
}

export function projectConfigForReport(
  config: Partial<UnifiedConfig>,
  stripFlags: RedteamReportStripFlags,
): Partial<UnifiedConfig> {
  const firstProvider = Array.isArray(config.providers) ? config.providers[0] : undefined;
  const providerRecord = isRecord(firstProvider) ? firstProvider : undefined;
  const providerId = typeof providerRecord?.id === 'string' ? providerRecord.id : undefined;
  const tools =
    providerId !== undefined && isRecord(providerRecord?.config)
      ? projectToolsForReport(providerRecord.config.tools, providerId)
      : undefined;
  const provider =
    providerId === undefined
      ? undefined
      : {
          id: providerId.slice(0, MAX_REPORT_TEXT_LENGTH),
          ...(typeof providerRecord?.label === 'string' && {
            label: providerRecord.label.slice(0, MAX_REPORT_TEXT_LENGTH),
          }),
          ...(tools !== undefined && { config: { tools } }),
        };
  let policyIndex = 0;
  const plugins = (
    Array.isArray(config.redteam?.plugins)
      ? config.redteam.plugins
          .map((plugin) =>
            projectPluginForReport(
              plugin,
              stripFlags.shouldStripPromptText,
              isRecord(plugin) && plugin.id === 'policy' ? policyIndex++ : 0,
            ),
          )
          .filter((plugin) => plugin !== undefined)
      : undefined
  ) as NonNullable<NonNullable<Partial<UnifiedConfig>['redteam']>['plugins']> | undefined;
  const frameworks = Array.isArray(config.redteam?.frameworks)
    ? config.redteam.frameworks.filter((framework) => typeof framework === 'string')
    : undefined;

  return {
    ...(typeof config.description === 'string' && {
      description: config.description.slice(0, MAX_REPORT_TEXT_LENGTH),
    }),
    ...(config.redteam && {
      redteam: {
        ...(config.redteam.injectVar !== undefined && { injectVar: config.redteam.injectVar }),
        ...(frameworks !== undefined && { frameworks }),
        ...(plugins !== undefined && { plugins }),
      },
    }),
    ...(provider && { providers: [provider] }),
  };
}

export function projectSummaryForReport(
  evaluateSummary: EvaluateSummaryV3 | EvaluateSummaryV2,
  injectVar: string,
  stripFlags: RedteamReportStripFlags,
  alreadyOutputProjected = false,
): EvaluateSummaryV3 | EvaluateSummaryV2 {
  const results = evaluateSummary.results.map((result, index) =>
    projectResultForReport(
      { ...result, testIdx: result.testIdx ?? index, promptIdx: result.promptIdx ?? 0 },
      injectVar,
      stripFlags,
      alreadyOutputProjected,
    ),
  );
  if ('table' in evaluateSummary) {
    return {
      ...evaluateSummary,
      results,
      table: {
        ...evaluateSummary.table,
        head: {
          ...evaluateSummary.table.head,
          prompts: evaluateSummary.table.head.prompts.map((prompt) =>
            projectPromptForReport(prompt, stripFlags.shouldStripPromptText),
          ),
        },
        body: [],
      },
    };
  }

  return {
    ...evaluateSummary,
    prompts: evaluateSummary.prompts.map((prompt) =>
      projectPromptForReport(prompt, stripFlags.shouldStripPromptText),
    ),
    results,
  };
}

export function sanitizeReportDetail(row: EvaluateResult, flags: ReturnType<typeof getStripFlags>) {
  const detail = sanitizeResultForJsonlArtifact(row, flags);
  if (flags.shouldStripPromptText) {
    detail.prompt = projectPromptForReport(detail.prompt, true);
  }
  return detail;
}

export function normalizeLegacyResultForDetail(
  value: unknown,
  testIdx: number,
  promptIdx: number,
  stripFlags = getStripFlags(),
): EvaluateResult | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const prompt = normalizePromptForReport(value.prompt, false);
  const testCase = isRecord(value.testCase) ? (value.testCase as AtomicTestCase) : {};
  const success = value.success === true;
  const failureReason =
    typeof value.failureReason === 'number' &&
    Object.values(ResultFailureReason).includes(value.failureReason as ResultFailureReason)
      ? (value.failureReason as ResultFailureReason)
      : success
        ? ResultFailureReason.NONE
        : ResultFailureReason.ASSERT;
  const normalizedResult: EvaluateResult = {
    ...(typeof value.id === 'string' && { id: value.id }),
    ...(typeof value.description === 'string' && { description: value.description }),
    testIdx,
    promptIdx,
    testCase,
    promptId:
      !stripFlags.shouldStripPromptText && typeof value.promptId === 'string'
        ? value.promptId
        : generateIdFromPrompt(prompt),
    provider: projectProviderForReport(value.provider, false),
    prompt,
    vars: isRecord(value.vars)
      ? (value.vars as EvaluateResult['vars'])
      : isRecord(testCase.vars)
        ? testCase.vars
        : {},
    ...(isRecord(value.response) && {
      response: value.response as EvaluateResult['response'],
    }),
    ...(typeof value.error === 'string' || value.error === null ? { error: value.error } : {}),
    failureReason,
    success,
    score: typeof value.score === 'number' && Number.isFinite(value.score) ? value.score : 0,
    latencyMs:
      typeof value.latencyMs === 'number' && Number.isFinite(value.latencyMs) ? value.latencyMs : 0,
    gradingResult: isRecord(value.gradingResult)
      ? (value.gradingResult as unknown as GradingResult)
      : value.gradingResult === null
        ? null
        : undefined,
    namedScores: isRecord(value.namedScores) ? (value.namedScores as Record<string, number>) : {},
    ...(typeof value.cost === 'number' && Number.isFinite(value.cost) && { cost: value.cost }),
    ...(isRecord(value.metadata) && { metadata: value.metadata }),
  };

  const sanitized = sanitizeReportDetail(normalizedResult, stripFlags);
  return {
    ...sanitized,
    provider: projectProviderForReport(sanitized.provider, false),
  };
}
