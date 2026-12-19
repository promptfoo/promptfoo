import React, { useEffect, useRef } from 'react';

import ErrorBoundary from '@app/components/ErrorBoundary';
import { Button } from '@app/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { Spinner } from '@app/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { EVAL_ROUTES, ROUTES } from '@app/constants/routes';
import { useToast } from '@app/hooks/useToast';
import { cn } from '@app/lib/utils';
import { callApi } from '@app/utils/api';
import { formatDuration } from '@app/utils/date';
import {
  isMediaRef,
  normalizeMediaText,
  resolveAudioSource,
  resolveBlobUri,
  resolveImageSource,
} from '@app/utils/media';
import {
  getIncurredTokenAccounting,
  getPrimaryTokenUsageLabel,
  getTokenUsageTotal,
} from '@app/utils/tokenUsage';
import { FILE_METADATA_KEY, HUMAN_ASSERTION_TYPE } from '@promptfoo/providers/constants';
import {
  type EvalResultsFilterMode,
  type EvaluateTable,
  type EvaluateTableOutput,
  type EvaluateTableRow,
  type GradingResult,
  type PromptMetrics,
  type ProviderOptions,
} from '@promptfoo/types';
import { EVAL_TABLE_MAX_PAGE_SIZE } from '@promptfoo/types/evalConstants';
import invariant from '@promptfoo/util/invariant';
import { getActualPrompt } from '@promptfoo/util/providerResponse';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import { ArrowLeft, ArrowRight, ExternalLink, X } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import CustomMetrics from './CustomMetrics';
import CustomMetricsDialog from './CustomMetricsDialog';
import EvalOutputCell from './EvalOutputCell';
import EvalOutputPromptDialog from './EvalOutputPromptDialog';
import { useFilterMode } from './FilterModeProvider';
import {
  formatAverageCost,
  formatExactMs,
  formatTotalCost,
  formatWholeNumber,
} from './metricFormatters';
import { ProviderDisplay } from './ProviderDisplay';
import { type ProviderDef } from './providerConfig';
import { isFilterApplied, useResultsViewSettingsStore, useTableStore } from './store';
import TruncatedText from './TruncatedText';
import { useHeaderCollapse } from './useHeaderCollapse';
import VariableMarkdownCell from './VariableMarkdownCell';
import type {
  Cell,
  CellContext,
  ColumnDef,
  ColumnSizingState,
  Row,
  VisibilityState,
} from '@tanstack/react-table';

import type { TruncatedTextProps } from './TruncatedText';
import './ResultsTable.css';

import { NumberInput } from '@app/components/ui/number-input';
import { isEncodingStrategy } from '@promptfoo/redteam/constants/strategies';
import {
  getNamedMetricTotals,
  getPromptPassStats,
  parseEvalOutputPromptHash,
  setEvalDetailsHash,
  useEvalDetailsHash,
} from './utils';

const PAGE_SIZE_OPTIONS = [10, 50, 100, 500, 1000].filter(
  (size) => size <= EVAL_TABLE_MAX_PAGE_SIZE,
);

function StorageRefAudioPlayer({ data, format = 'mp3' }: { data: string; format?: string }) {
  const audioUrl = isMediaRef(data)
    ? resolveBlobUri(data)
    : data.startsWith('data:')
      ? data
      : `data:audio/${format};base64,${data}`;

  if (!audioUrl) {
    return <span className="text-xs text-destructive">Failed to load audio</span>;
  }

  return (
    <audio key={audioUrl} controls style={{ maxWidth: '100%', height: '32px' }}>
      <source src={audioUrl} type={`audio/${format}`} />
      Your browser does not support the audio element.
    </audio>
  );
}

const METADATA_COLUMN_MIN_SIZE_PX = 160;
const METADATA_COLUMN_MAX_SIZE_PX = 360;
const METADATA_COLUMN_HORIZONTAL_PADDING_PX = 48;
const METADATA_COLUMN_CHARACTER_WIDTH_PX = 8;
const METADATA_COLUMN_WIDTH_PERCENTILE = 0.8;
const PROMPT_COLUMN_SIZE_PX = 480;
const MEDIA_MIME_PATTERNS = {
  audio: /(?:^|[;,\s=:])audio\/[a-z0-9.+-]+(?:$|[;,\s])/i,
  image: /(?:^|[;,\s=:])image\/[a-z0-9.+-]+(?:$|[;,\s])/i,
} as const;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function getMetadataColumnDisplayText(value: unknown): string {
  if (value == null) {
    return '';
  }

  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function getLongestMetadataLineLength(value: unknown): number {
  return getMetadataColumnDisplayText(value)
    .split(/\r?\n/)
    .reduce((maxLength, line) => Math.max(maxLength, line.length), 0);
}

function estimateMetadataColumnSize(header: string, values: unknown[]): number {
  const contentLengths = values
    .map((value) => getLongestMetadataLineLength(value))
    .sort((a, b) => a - b);
  const percentileIndex = Math.max(
    0,
    Math.ceil(contentLengths.length * METADATA_COLUMN_WIDTH_PERCENTILE) - 1,
  );
  const representativeContentLength = contentLengths[percentileIndex] ?? 0;
  const representativeLength = Math.max(header.length, representativeContentLength);

  return clamp(
    representativeLength * METADATA_COLUMN_CHARACTER_WIDTH_PX +
      METADATA_COLUMN_HORIZONTAL_PADDING_PX,
    METADATA_COLUMN_MIN_SIZE_PX,
    METADATA_COLUMN_MAX_SIZE_PX,
  );
}

function TableHeader({
  text,
  maxLength,
  expandedText,
  resourceId,
  className,
}: TruncatedTextProps & { expandedText?: string; resourceId?: string; className?: string }) {
  const [promptOpen, setPromptOpen] = React.useState(false);
  const handlePromptOpen = () => {
    setPromptOpen(true);
  };
  const handlePromptClose = () => {
    setPromptOpen(false);
  };
  return (
    <div className={`${className || ''} flex items-center gap-1`}>
      {expandedText ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              className="text-left cursor-pointer transition-colors px-2 py-1.5 -mx-2 rounded-md bg-muted/50 hover:bg-muted text-muted-foreground hover:text-foreground font-mono text-[13px]"
              onClick={handlePromptOpen}
            >
              <span className="line-clamp-3">{text}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent>View prompt</TooltipContent>
        </Tooltip>
      ) : (
        <TruncatedText text={text} maxLength={maxLength} />
      )}
      {expandedText && (
        <>
          {promptOpen && (
            <EvalOutputPromptDialog
              open={promptOpen}
              onClose={handlePromptClose}
              prompt={expandedText}
            />
          )}
          {resourceId && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Link
                  to={ROUTES.PROMPT_DETAIL(resourceId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="View other evals and datasets for this prompt"
                  className="action"
                >
                  <ExternalLink className="size-4" />
                </Link>
              </TooltipTrigger>
              <TooltipContent>View other evals and datasets for this prompt</TooltipContent>
            </Tooltip>
          )}
        </>
      )}
    </div>
  );
}

function getVariableCellValue({
  row,
  varName,
  injectVarName,
  fallbackValue,
}: {
  row: EvaluateTableRow;
  varName: string;
  injectVarName: string;
  fallbackValue: string | object;
}): string | object {
  let value = fallbackValue;

  if (varName === injectVarName) {
    for (const output of row.outputs || []) {
      const actualPrompt = getActualPrompt(output?.response);
      if (actualPrompt) {
        value = actualPrompt;
        break;
      }
    }
  }

  if (value && value !== '') {
    return value;
  }

  for (const output of row.outputs || []) {
    const transformVars = output?.metadata?.transformDisplayVars as
      | Record<string, string>
      | undefined;
    if (transformVars?.[varName]) {
      return transformVars[varName];
    }
  }

  return value;
}

type FileMetadata = { path: string; type: string; format?: string };

function getFileMetadata(row: EvaluateTableRow, varName: string): FileMetadata | undefined {
  return row.outputs?.[0]?.metadata?.[FILE_METADATA_KEY]?.[varName];
}

function renderMediaVariableCell(mediaMetadata: FileMetadata, value: string): React.ReactNode {
  const { type: mediaType, format = '' } = mediaMetadata;
  const normalizedValue = normalizeMediaText(value);
  const isRefValue = isMediaRef(value);
  const audioSource =
    mediaType === 'audio'
      ? resolveAudioSource(isRefValue ? { format, blobRef: value } : { data: value, format })
      : null;
  const imageSrc =
    mediaType === 'image' ? resolveImageSource({ data: value, format, blobRef: value }) : undefined;

  const mediaElement =
    mediaType === 'audio' && audioSource ? (
      <audio controls style={{ maxWidth: '100%' }}>
        <source src={audioSource.src} type={audioSource.type || 'audio/mpeg'} />
        Your browser does not support the audio element.
      </audio>
    ) : mediaType === 'video' ? (
      <video controls style={{ maxWidth: '100%', maxHeight: '200px' }}>
        <source
          src={
            normalizedValue.startsWith('data:') ||
            normalizedValue.startsWith('http') ||
            normalizedValue.startsWith('/api/')
              ? normalizedValue
              : `data:${mediaType}/${format};base64,${value}`
          }
          type={`video/${format || 'mp4'}`}
        />
        Your browser does not support the video element.
      </video>
    ) : mediaType === 'image' && imageSrc ? (
      <VariableImage key={imageSrc} imgSrc={imageSrc} alt="Input image" />
    ) : null;

  if (!mediaElement) {
    return null;
  }

  return (
    <div className="cell">
      <div style={{ marginBottom: '8px' }}>{mediaElement}</div>
      <Tooltip>
        <TooltipTrigger asChild>
          <span style={{ fontSize: '0.8em', color: '#666' }}>
            {mediaMetadata.path} ({mediaType}/{format})
          </span>
        </TooltipTrigger>
        <TooltipContent>Original file path</TooltipContent>
      </Tooltip>
    </div>
  );
}

function renderDecodedVariableCell({
  value,
  varName,
  row,
  injectVarName,
  maxTextLength,
  cellContent,
}: {
  value: string | object;
  varName: string;
  row: EvaluateTableRow;
  injectVarName: string;
  maxTextLength: number;
  cellContent: React.ReactNode;
}): React.ReactNode {
  const testMetadata: Record<string, unknown> = row.test?.metadata || {};
  const metadataOriginal =
    typeof testMetadata.originalText === 'string' ? testMetadata.originalText : undefined;
  const strategyId = testMetadata.strategyId;
  const shouldShowOriginal =
    varName === injectVarName &&
    typeof strategyId === 'string' &&
    isEncodingStrategy(strategyId) &&
    Boolean(metadataOriginal);

  if (!shouldShowOriginal) {
    return (
      <div className="cell" data-capture="true">
        {cellContent}
      </div>
    );
  }

  const isAudioContent =
    strategyId === 'audio' ||
    (typeof value === 'string' && isMediaRef(value) && MEDIA_MIME_PATTERNS.audio.test(value));
  const isImageContent =
    strategyId === 'image' ||
    (typeof value === 'string' && isMediaRef(value) && MEDIA_MIME_PATTERNS.image.test(value));

  return (
    <div className="cell" data-capture="true">
      {isAudioContent && typeof value === 'string' ? (
        <div>
          <StorageRefAudioPlayer data={value} />
        </div>
      ) : isImageContent ? (
        <div>
          {typeof value === 'string' && isMediaRef(value) ? (
            <span className="text-xs text-muted-foreground">
              Image preview not yet supported for storage refs
            </span>
          ) : (
            cellContent
          )}
        </div>
      ) : (
        cellContent
      )}

      {metadataOriginal && (
        <div className="mt-1.5 text-muted-foreground text-[0.8em]">
          <strong>Original (decoded):</strong>{' '}
          <TruncatedText text={String(metadataOriginal)} maxLength={maxTextLength} />
        </div>
      )}
    </div>
  );
}

function renderVariableCell({
  info,
  varName,
  injectVarName,
  maxTextLength,
  renderMarkdown,
}: {
  info: CellContext<EvaluateTableRow, string>;
  varName: string;
  injectVarName: string;
  maxTextLength: number;
  renderMarkdown: boolean;
}): React.ReactNode {
  const row = info.row.original;
  let value = getVariableCellValue({
    row,
    varName,
    injectVarName,
    fallbackValue: info.getValue(),
  });

  const file = getFileMetadata(row, varName);
  if (file && file.type !== 'image' && typeof value === 'string') {
    const media = renderMediaVariableCell(file, value);
    if (media) {
      return media;
    }
  }

  if (typeof value === 'object') {
    value = JSON.stringify(value, null, 2);
    if (renderMarkdown) {
      value = `\`\`\`json\n${value}\n\`\`\``;
    }
  }

  const cellContent = renderMarkdown ? (
    <VariableMarkdownCell value={value} maxTextLength={maxTextLength} />
  ) : (
    <TruncatedText text={value} maxLength={maxTextLength} />
  );

  return renderDecodedVariableCell({
    value,
    varName,
    row,
    injectVarName,
    maxTextLength,
    cellContent,
  });
}

type PromptMetricDetails = {
  metrics?: PromptMetrics;
  filteredMetrics?: PromptMetrics;
  testCount: number;
  filteredCount?: number;
  isRedteam: boolean;
};

function formatProviderString(prompt: EvaluateTable['head']['prompts'][number]): string {
  if (typeof prompt.provider === 'string') {
    return prompt.provider;
  }

  if (typeof prompt.provider === 'object' && prompt.provider !== null) {
    return (prompt.provider as ProviderOptions).id || JSON.stringify(prompt.provider);
  }

  return String(prompt.provider || 'Unknown provider');
}

function renderFilteredSuffix(value: React.ReactNode, unit = 'filtered'): React.ReactNode {
  return (
    <span style={{ fontSize: '0.9em', color: '#666', marginLeft: '4px' }}>
      ({value} {unit})
    </span>
  );
}

function renderRequestMetric(
  metrics: PromptMetrics | undefined,
  isRedteam: boolean,
): React.ReactNode {
  if (metrics?.tokenUsage?.numRequests === undefined) {
    return null;
  }

  return (
    <div>
      <strong>{isRedteam ? 'Probes:' : 'Requests:'}</strong> {metrics.tokenUsage.numRequests}
    </div>
  );
}

function renderAssertMetric(metrics: PromptMetrics | undefined): React.ReactNode {
  const total = (metrics?.assertFailCount ?? 0) + (metrics?.assertPassCount ?? 0);
  if (!total) {
    return null;
  }

  return (
    <div>
      <strong>Asserts:</strong> {metrics?.assertPassCount || 0}/{total} passed
    </div>
  );
}

function renderCostMetric({
  metrics,
  filteredMetrics,
  testCount,
  filteredCount,
}: PromptMetricDetails): React.ReactNode {
  if (!metrics?.cost) {
    return null;
  }

  const totalAverage = testCount ? metrics.cost / testCount : 0;
  return (
    <div>
      <strong>Total Cost:</strong>{' '}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="cursor-help">${formatTotalCost(metrics.cost)}</span>
        </TooltipTrigger>
        <TooltipContent>{`Average: $${formatAverageCost(totalAverage)} per test`}</TooltipContent>
      </Tooltip>
      {filteredMetrics?.cost && filteredCount
        ? renderFilteredSuffix(`$${formatTotalCost(filteredMetrics.cost)}`)
        : null}
    </div>
  );
}

function renderTokenMetrics({
  metrics,
  filteredMetrics,
  testCount,
  filteredCount,
  isRedteam,
}: PromptMetricDetails): React.ReactNode {
  const primaryTokens = getTokenUsageTotal(metrics?.tokenUsage);
  const attackerTokens = getTokenUsageTotal(metrics?.tokenUsage?.attacker);
  const gradingTokens = getTokenUsageTotal(metrics?.tokenUsage?.assertions);
  const incurredAccounting = getIncurredTokenAccounting(metrics?.tokenUsage);

  if (primaryTokens === 0 && attackerTokens === 0 && gradingTokens === 0) {
    return null;
  }

  const totalTokens = primaryTokens + attackerTokens + gradingTokens;
  const filteredPrimaryTokens = filteredMetrics?.tokenUsage
    ? getTokenUsageTotal(filteredMetrics.tokenUsage)
    : undefined;
  const filteredAttackerTokens = filteredMetrics?.tokenUsage
    ? getTokenUsageTotal(filteredMetrics.tokenUsage.attacker)
    : undefined;
  const filteredGradingTokens = filteredMetrics?.tokenUsage
    ? getTokenUsageTotal(filteredMetrics.tokenUsage.assertions)
    : undefined;
  const filteredTokens =
    filteredPrimaryTokens === undefined
      ? undefined
      : filteredPrimaryTokens + (filteredAttackerTokens ?? 0) + (filteredGradingTokens ?? 0);
  const totalAverage = testCount ? totalTokens / testCount : 0;
  const filteredAverage =
    filteredTokens !== undefined && filteredCount ? filteredTokens / filteredCount : undefined;

  return (
    <>
      <div>
        <strong>Total Tokens:</strong> {formatWholeNumber(totalTokens)}
        {filteredTokens === undefined
          ? null
          : renderFilteredSuffix(formatWholeNumber(filteredTokens))}
      </div>
      <div>
        <strong>{getPrimaryTokenUsageLabel(isRedteam)} Tokens:</strong>{' '}
        {formatWholeNumber(primaryTokens)}
        {filteredPrimaryTokens === undefined
          ? null
          : renderFilteredSuffix(formatWholeNumber(filteredPrimaryTokens))}
      </div>
      {attackerTokens > 0 ? (
        <div>
          <strong>Attacker Tokens:</strong> {formatWholeNumber(attackerTokens)}
          {filteredAttackerTokens === undefined
            ? null
            : renderFilteredSuffix(formatWholeNumber(filteredAttackerTokens))}
        </div>
      ) : null}
      {gradingTokens > 0 ? (
        <div>
          <strong>Grading Tokens:</strong> {formatWholeNumber(gradingTokens)}
          {filteredGradingTokens === undefined
            ? null
            : renderFilteredSuffix(formatWholeNumber(filteredGradingTokens))}
        </div>
      ) : null}
      {incurredAccounting ? (
        <>
          <div>
            <strong>Incurred Tokens:</strong> {formatWholeNumber(incurredAccounting.incurredTokens)}
          </div>
          <div>
            <strong>Cached Savings:</strong> {formatWholeNumber(incurredAccounting.cachedSavings)}
          </div>
          <div>
            <strong>Actual Target Requests:</strong>{' '}
            {formatWholeNumber(incurredAccounting.actualRequests)}
          </div>
        </>
      ) : null}
      <div>
        <strong>Avg Tokens:</strong> {formatWholeNumber(totalAverage)}
        {filteredAverage === undefined
          ? null
          : renderFilteredSuffix(formatWholeNumber(filteredAverage))}
      </div>
    </>
  );
}

function renderLatencyMetric({
  metrics,
  filteredMetrics,
  testCount,
  filteredCount,
}: PromptMetricDetails): React.ReactNode {
  if (!metrics?.totalLatencyMs) {
    return null;
  }

  const totalAverage = testCount ? metrics.totalLatencyMs / testCount : 0;
  const filteredAverage =
    filteredMetrics?.totalLatencyMs != null && filteredCount
      ? filteredMetrics.totalLatencyMs / filteredCount
      : undefined;

  const formatLatency = (ms: number) => formatDuration(ms) ?? `${formatWholeNumber(ms)} ms`;
  const exactTotalMs = formatExactMs(totalAverage);

  return (
    <div>
      <strong>Avg Latency:</strong>{' '}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="cursor-help" aria-label={exactTotalMs}>
            {formatLatency(totalAverage)}
          </span>
        </TooltipTrigger>
        <TooltipContent>{exactTotalMs}</TooltipContent>
      </Tooltip>
      {filteredAverage === undefined ? null : renderFilteredSuffix(formatLatency(filteredAverage))}
    </div>
  );
}

function renderTokensPerSecondMetric(metrics: PromptMetrics | undefined): React.ReactNode {
  if (!metrics?.totalLatencyMs || !metrics.tokenUsage?.completion) {
    return null;
  }

  const tokPerSec =
    metrics.totalLatencyMs > 0
      ? metrics.tokenUsage.completion / (metrics.totalLatencyMs / 1000)
      : 0;

  return (
    <div>
      <strong>Tokens/Sec:</strong> {formatWholeNumber(tokPerSec)}
    </div>
  );
}

function averageComponentResultScore(
  componentResults: NonNullable<GradingResult['componentResults']>,
  fallbackScore: EvaluateTableOutput['score'],
): EvaluateTableOutput['score'] {
  const scores = componentResults
    .map((result) => result.score)
    .filter((resultScore): resultScore is number => typeof resultScore === 'number');

  if (scores.length === 0) {
    return fallbackScore;
  }

  return scores.reduce((sum, resultScore) => sum + resultScore, 0) / scores.length;
}

const MANUAL_OVERRIDE = 'Manual result (overrides all other grading results)';

function rateOutput(
  output: EvaluateTableOutput,
  isPass?: boolean | null,
  score?: number,
  comment?: string,
) {
  const { componentResults, ...prior }: Partial<GradingResult> = output.gradingResult ?? {};
  const pass = isPass ?? output.pass;
  const fallback = isPass == null ? output.score : Number(isPass);
  const finalScore = score === undefined ? fallback : score;
  // Comment-only edits preserve the original grade even if it differs from the output.
  const commentOnly = isPass === undefined && score === undefined;
  const gradingResult: GradingResult = {
    ...prior,
    pass: commentOnly ? (prior.pass ?? pass) : pass,
    score: commentOnly ? (prior.score ?? finalScore) : finalScore,
    reason: commentOnly || isPass === null ? (prior.reason ?? 'Manual result') : MANUAL_OVERRIDE,
    comment,
  };

  if (isPass === undefined) {
    if (componentResults?.length) {
      gradingResult.componentResults = componentResults;
    }
    return { ...output, pass, score: finalScore, gradingResult };
  }

  const results = [...(componentResults || [])];
  gradingResult.componentResults = results;
  const index = results.findIndex((result) => result.assertion?.type === HUMAN_ASSERTION_TYPE);
  if (isPass === null) {
    if (index !== -1) {
      results.splice(index, 1);
    }
    if (results.length) {
      gradingResult.pass = results.every((result) => result.pass);
      gradingResult.score = averageComponentResultScore(results, finalScore);
    }
    if (gradingResult.reason === MANUAL_OVERRIDE) {
      gradingResult.reason = results[0]?.reason || 'Manual rating cleared';
    }
    if (gradingResult.assertion?.type === HUMAN_ASSERTION_TYPE) {
      delete gradingResult.assertion;
    }
  } else {
    results[index === -1 ? results.length : index] = {
      pass,
      score: finalScore,
      reason: MANUAL_OVERRIDE,
      comment,
      assertion: { type: HUMAN_ASSERTION_TYPE },
    };
  }

  return { ...output, pass: gradingResult.pass, score: gradingResult.score, gradingResult };
}

async function saveManualRating({
  evalId,
  resultId,
  version,
  gradingResult,
  table,
}: {
  evalId: string | null;
  resultId: string;
  version: number | null | undefined;
  gradingResult: GradingResult;
  table: EvaluateTable;
}): Promise<void> {
  invariant(evalId, 'Cannot save manual rating without an evaluation ID');

  const response =
    version && version >= 4
      ? await callApi(EVAL_ROUTES.RESULT_RATING(evalId, resultId), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ...gradingResult }),
        })
      : await callApi(EVAL_ROUTES.DETAIL(evalId), {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ table }),
        });

  if (!response.ok) {
    throw new Error('Network response was not ok');
  }
}

function PromptColumnHeader({
  prompt,
  idx,
  filteredMetrics,
  showStats,
  isRedteam,
  config,
  maxTextLength,
  setFilterMode,
  setCustomMetricsDialogOpen,
}: {
  prompt: EvaluateTable['head']['prompts'][number];
  idx: number;
  filteredMetrics?: PromptMetrics;
  showStats: boolean;
  isRedteam: boolean;
  config: ReturnType<typeof useTableStore.getState>['config'];
  maxTextLength: number;
  setFilterMode: (mode: EvalResultsFilterMode) => void;
  setCustomMetricsDialogOpen: (open: boolean) => void;
}) {
  const metrics = prompt.metrics;
  const total = getPromptPassStats(metrics);
  const totalCases = `${total.passed || 0}/${total.count}`;
  const filtered = filteredMetrics && getPromptPassStats(filteredMetrics);
  // A partial result can supply a denominator for averages without a filtered pass rate.
  const showFiltered = filtered && filteredMetrics?.testPassCount != null;
  const rate = showFiltered ? filtered.rate : total.rate || 0;
  const details = {
    metrics,
    filteredMetrics,
    testCount: total.count,
    filteredCount: filtered?.count,
    isRedteam,
  };

  return (
    <div className="output-header">
      <div className="pills collapse-font-small">
        {prompt.provider ? (
          <div className="provider">
            <ProviderDisplay
              providerString={formatProviderString(prompt)}
              providersArray={config?.providers as ProviderDef[] | undefined}
              fallbackIndex={idx}
            />
          </div>
        ) : null}
        <div className="summary">
          <div className={`highlight success-${Math.round(rate / 20) * 20}`}>
            {showFiltered ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <strong>{filtered.rate.toFixed(2)}% passing</strong> ({filtered.passed}/
                    {filtered.count} filtered, {totalCases} total)
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {`Filtered: ${filtered.passed}/${filtered.count} passing (${filtered.rate.toFixed(2)}%). Total: ${totalCases} passing (${total.rate.toFixed(2)}%)`}
                </TooltipContent>
              </Tooltip>
            ) : (
              <>
                <strong>{total.rate.toFixed(2)}% passing</strong> ({totalCases} cases)
              </>
            )}
          </div>
        </div>
        {metrics?.testErrorCount && metrics.testErrorCount > 0 ? (
          <button
            type="button"
            className="summary error-pill border-0 bg-transparent p-0 text-left"
            onClick={() => setFilterMode('errors')}
          >
            <div className="highlight fail">
              <strong>Errors:</strong> {metrics?.testErrorCount || 0}
            </div>
          </button>
        ) : null}
        {!isRedteam && metrics?.namedScores && Object.keys(metrics.namedScores).length > 0 ? (
          <div className="collapse-hidden">
            <CustomMetrics
              lookup={metrics.namedScores}
              metricTotals={getNamedMetricTotals(metrics)}
              onShowMore={() => setCustomMetricsDialogOpen(true)}
            />
          </div>
        ) : null}
      </div>
      <TableHeader
        className="prompt-container collapse-font-small"
        text={prompt.label || prompt.display || prompt.raw}
        expandedText={prompt.raw}
        maxLength={maxTextLength}
        resourceId={prompt.id}
      />
      {showStats && (
        <div className="prompt-detail collapse-hidden">
          {renderRequestMetric(metrics, isRedteam)}
          {renderAssertMetric(metrics)}
          {renderCostMetric(details)}
          {renderTokenMetrics(details)}
          {renderLatencyMetric(details)}
          {renderTokensPerSecondMetric(metrics)}
        </div>
      )}
    </div>
  );
}

function isMetadataColumn(columnId: string): boolean {
  return (
    columnId.startsWith('Variable') ||
    columnId.startsWith('TransformVar_') ||
    columnId === 'description'
  );
}

function renderVariableImage(
  cell: Cell<EvaluateTableRow, unknown>,
  headVars: string[],
  injectVarName: string,
  maxTextLength: number,
) {
  const columnId = cell.column.id;
  if (columnId === 'description') {
    return;
  }

  const row = cell.row.original;
  const variable = columnId.match(/^Variable (\d+)$/);
  const varName = variable
    ? headVars[Number(variable[1]) - 1]
    : columnId.startsWith('TransformVar_')
      ? columnId.slice('TransformVar_'.length)
      : undefined;
  const fallbackValue = cell.getValue<string>();
  const file = varName === undefined ? undefined : getFileMetadata(row, varName);
  let imgSrc: string | undefined;
  if (typeof fallbackValue === 'string' && !(varName && file)) {
    const value = varName
      ? getVariableCellValue({ row, varName, injectVarName, fallbackValue })
      : fallbackValue;
    imgSrc = typeof value === 'string' ? resolveImageSource(value) : undefined;
  }
  if (!imgSrc) {
    // Keep file previews outside the column renderer, which remounts when ratings change.
    if (variable && varName !== undefined && file?.type === 'image') {
      const value = getVariableCellValue({ row, varName, injectVarName, fallbackValue });
      return typeof value === 'string' ? renderMediaVariableCell(file, value) : null;
    }
    return;
  }

  let originalImageText: string | undefined;
  if (variable && varName === injectVarName) {
    const imageText = row.test?.vars?.image_text;
    const originalText = row.test?.metadata?.originalText;
    originalImageText =
      (typeof imageText === 'string' && imageText) ||
      (typeof originalText === 'string' ? originalText : undefined);
  }
  return (
    <>
      <VariableImage key={imgSrc} imgSrc={imgSrc} alt="Base64 encoded image" />
      {originalImageText ? (
        <div className="mt-1.5 text-muted-foreground text-[0.8em]">
          <strong>Original (image text):</strong>{' '}
          <TruncatedText text={originalImageText} maxLength={maxTextLength} />
        </div>
      ) : null}
    </>
  );
}

function VariableImage({ imgSrc, alt }: { imgSrc: string; alt: string }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <img
        src={imgSrc}
        alt={alt}
        style={{
          maxWidth: '100%',
          maxHeight: '200px',
          height: 'auto',
          objectFit: 'contain',
          cursor: 'pointer',
        }}
        onClick={() => setOpen(true)}
      />
      {open && (
        <div className="lightbox" onClick={() => setOpen(false)}>
          <img
            src={imgSrc}
            alt="Lightbox"
            style={{
              maxWidth: '90%',
              maxHeight: '90vh',
              objectFit: 'contain',
            }}
          />
        </div>
      )}
    </>
  );
}

function ResultsTableBodyRow({
  row,
  pageSize,
  headVars,
  injectVarName,
  maxTextLength,
}: {
  row: Row<EvaluateTableRow>;
  pageSize: number;
  headVars: string[];
  injectVarName: string;
  maxTextLength: number;
}) {
  let colBorderDrawn = false;

  return (
    <tr id={`row-${row.index % pageSize}`}>
      {row.getVisibleCells().map((cell) => {
        const isMetadata = isMetadataColumn(cell.column.id);
        const firstPrompt = !isMetadata && !colBorderDrawn;
        if (firstPrompt) {
          colBorderDrawn = true;
        }

        const image = renderVariableImage(cell, headVars, injectVarName, maxTextLength);
        return (
          <td
            tabIndex={0}
            key={cell.id}
            style={{ width: cell.column.getSize() }}
            className={cn(
              isMetadata && 'variable',
              firstPrompt ? 'first-prompt-col' : 'second-prompt-column',
            )}
          >
            {image ? (
              <React.Fragment key={row.original.outputs?.[0]?.id ?? row.original.testIdx}>
                {image}
              </React.Fragment>
            ) : (
              flexRender(cell.column.columnDef.cell, cell.getContext())
            )}
          </td>
        );
      })}
    </tr>
  );
}

interface ResultsTableProps {
  maxTextLength: number;
  columnVisibility: VisibilityState;
  wordBreak: 'break-word' | 'break-all';
  filterMode: EvalResultsFilterMode;
  debouncedSearchText?: string;
  showStats: boolean;
  zoom: number;
}

function ResultsTableColumnGroup({
  reactTable,
}: {
  reactTable: ReturnType<typeof useReactTable<EvaluateTableRow>>;
}) {
  return (
    <colgroup>
      {reactTable.getVisibleLeafColumns().map((column) => (
        <col key={column.id} style={{ width: column.getSize() }} />
      ))}
    </colgroup>
  );
}

function ResultsTableHeader({
  reactTable,
  tableWidth,
  maxTextLength,
  wordBreak,
  headerScrollRef,
  stickyHeader,
  setStickyHeader,
  hasMinimalScrollRoom,
  zoom,
}: {
  reactTable: ReturnType<typeof useReactTable<EvaluateTableRow>>;
  tableWidth: number;
  maxTextLength: number;
  wordBreak: 'break-word' | 'break-all';
  headerScrollRef: React.RefObject<HTMLDivElement | null>;
  stickyHeader: boolean;
  setStickyHeader: (sticky: boolean) => void;
  hasMinimalScrollRoom: boolean;
  zoom: number;
}) {
  const collapsed = useHeaderCollapse(stickyHeader);

  return (
    <div
      data-testid="results-table-header"
      data-header-collapsed={collapsed}
      className={cn(
        'relative -mx-4 overflow-hidden border-t border-border',
        stickyHeader && 'results-table-sticky',
        stickyHeader && collapsed !== undefined && 'results-table-scroll-fallback',
        hasMinimalScrollRoom && 'minimal-scroll-room',
      )}
    >
      <div className="header-dismiss" style={{ display: stickyHeader ? undefined : 'none' }}>
        <button
          type="button"
          onClick={() => setStickyHeader(false)}
          aria-label="Dismiss sticky header"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md bg-muted text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-4" />
        </button>
      </div>
      <div
        ref={headerScrollRef}
        data-testid="results-table-header-scroll-container"
        className="overflow-x-auto overflow-y-hidden overscroll-x-contain px-4"
      >
        <table
          className={`results-table results-table-header-table firefox-fix ${
            maxTextLength <= 25 ? 'compact' : ''
          }`}
          style={{
            wordBreak,
            width: `${tableWidth}px`,
            zoom,
          }}
        >
          <ResultsTableColumnGroup reactTable={reactTable} />
          <thead>
            {reactTable.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id} className="header">
                {headerGroup.headers.map((header, headerIndex) => {
                  const isMetadataCol = isMetadataColumn(header.column.id);
                  const isFinalRow = headerGroup.depth === 1;

                  return (
                    <th
                      key={header.id}
                      tabIndex={0}
                      colSpan={header.colSpan}
                      style={{
                        width: header.getSize(),
                        borderLeft: headerIndex === 0 ? undefined : 'none',
                        borderBottom:
                          !isMetadataCol && isFinalRow ? '2px solid var(--border-color)' : 'none',
                        height: isFinalRow ? 'fit-content' : 'auto',
                      }}
                    >
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                      <div
                        onMouseDown={header.getResizeHandler()}
                        onTouchStart={header.getResizeHandler()}
                        className={`resizer ${header.column.getIsResizing() ? 'isResizing' : ''}`}
                      />
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
        </table>
      </div>
    </div>
  );
}

function ResultsTable({
  maxTextLength,
  columnVisibility,
  wordBreak,
  filterMode,
  debouncedSearchText,
  showStats,
  zoom,
}: ResultsTableProps) {
  const {
    evalId,
    table,
    setTable,
    config,
    version,
    filteredMetrics,
    filteredResultsCount,
    fetchEvalData,
    isFetching,
    filters,
  } = useTableStore();
  const { inComparisonMode, comparisonEvalIds, renderMarkdown, stickyHeader, setStickyHeader } =
    useResultsViewSettingsStore();
  const { setFilterMode } = useFilterMode();

  const { showToast } = useToast();
  const navigate = useNavigate();
  const locationHash = useEvalDetailsHash();

  invariant(table, 'Table should be defined');
  const { head, body } = table;

  const isRedteam = React.useMemo(() => {
    return config?.redteam !== undefined;
  }, [config?.redteam]);

  const visiblePromptCount = React.useMemo(
    () => head.prompts.filter((_, idx) => columnVisibility[`Prompt ${idx + 1}`] !== false).length,
    [head.prompts, columnVisibility],
  );

  const [pagination, setPagination] = React.useState<{ pageIndex: number; pageSize: number }>({
    pageIndex: 0,
    // Eval's initial table request always uses a limit of 50, even when the
    // previous eval's count is still visible while switching evaluations.
    pageSize: 50,
  });

  // Keep column widths stable across pagination and filtered metric updates.
  const [columnSizing, setColumnSizing] = React.useState<ColumnSizingState>({});
  const tableRef = useRef<HTMLDivElement>(null);

  // Ratings can change the number of matching rows. Keep the current page and
  // page size unless that page no longer exists.
  React.useEffect(() => {
    setPagination((prev) => {
      const lastPageIndex = Math.max(0, Math.ceil(filteredResultsCount / prev.pageSize) - 1);
      return prev.pageIndex > lastPageIndex ? { ...prev, pageIndex: lastPageIndex } : prev;
    });
  }, [filteredResultsCount]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  const handleRating = React.useCallback(
    async (
      rowIndex: number,
      promptIndex: number,
      resultId: string,
      isPass?: boolean | null,
      score?: number,
      comment?: string,
    ) => {
      const rows = [...body];
      const outputs = [...rows[rowIndex].outputs];
      const updated = rateOutput(outputs[promptIndex], isPass, score, comment);
      outputs[promptIndex] = updated;
      rows[rowIndex] = { ...rows[rowIndex], outputs };
      const newTable = { head, body: rows };

      setTable(newTable);
      if (inComparisonMode) {
        showToast('Ratings are not saved in comparison mode', 'warning');
      } else {
        try {
          await saveManualRating({
            evalId,
            resultId,
            version,
            gradingResult: updated.gradingResult,
            table: newTable,
          });
        } catch (error) {
          console.error('Failed to update table:', error);
        }
      }
    },
    [body, head, setTable, evalId, inComparisonMode, showToast],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: row positions should stay paired with the loaded body until the next page payload arrives.
  const rowPositionOffset = React.useMemo(() => pagination.pageIndex * pagination.pageSize, [body]);

  const transformDisplayVarKeys = React.useMemo(() => {
    const transformVarKeys = new Set<string>();

    body.forEach((row) => {
      row.outputs?.forEach((output) => {
        const transformVars = output?.metadata?.transformDisplayVars as
          | Record<string, string>
          | undefined;
        if (transformVars) {
          Object.keys(transformVars).forEach((key) => transformVarKeys.add(key));
        }
      });
    });

    if (transformVarKeys.size === 0) {
      return [];
    }

    const existingVarNames = new Set(head.vars);
    return Array.from(transformVarKeys).filter((key) => !existingVarNames.has(key));
  }, [head.vars, body]);

  const hasDescriptionColumn = React.useMemo(
    () => body.some((row) => row.test.description),
    [body],
  );

  const injectVarName = config?.redteam?.injectVar || 'prompt';

  const variableColumnSizes = React.useMemo(
    () =>
      head.vars.map((varName, idx) =>
        estimateMetadataColumnSize(
          varName,
          body.map((row) =>
            getVariableCellValue({
              row,
              varName,
              injectVarName,
              fallbackValue: row.vars[idx],
            }),
          ),
        ),
      ),
    [head.vars, injectVarName, body],
  );

  const transformDisplayVarColumnSizes = React.useMemo(() => {
    return Object.fromEntries(
      transformDisplayVarKeys.map((varName) => [
        varName,
        estimateMetadataColumnSize(
          varName.replace(/^__/, ''),
          body.map((row) => {
            const transformVars = row.outputs?.[0]?.metadata?.transformDisplayVars as
              | Record<string, string>
              | undefined;
            return transformVars?.[varName] || '';
          }),
        ),
      ]),
    ) as Record<string, number>;
  }, [body, transformDisplayVarKeys]);

  const descriptionColumnSize = React.useMemo(
    () =>
      estimateMetadataColumnSize(
        'Description',
        hasDescriptionColumn ? body.map((row) => row.test.description || '') : [],
      ),
    [body, hasDescriptionColumn],
  );

  const parseQueryParams = (queryString: string) => {
    return Object.fromEntries(new URLSearchParams(queryString));
  };

  // Clear both deep-link forms in the browser URL before synchronizing React Router.
  // The row-jump effect below reads the live URL in this same effect cycle.
  const clearRowDeepLink = React.useCallback(() => {
    const url = new URL(window.location.href);
    const hasDetailsHash = parseEvalOutputPromptHash(url.hash) !== null;
    if (!url.searchParams.has('rowId') && !hasDetailsHash) {
      return;
    }

    url.searchParams.delete('rowId');
    if (hasDetailsHash) {
      setEvalDetailsHash('');
      url.hash = '';
    } else {
      window.history.replaceState(window.history.state, '', url);
    }

    navigate({ pathname: url.pathname, search: url.search, hash: url.hash }, { replace: true });
  }, [navigate]);

  // Create a stable reference for applied filters to avoid unnecessary re-renders
  const appliedFiltersString = React.useMemo(() => {
    const appliedFilters = filters.values.filter(isFilterApplied);
    return JSON.stringify(
      appliedFilters.map((f) => ({
        type: f.type,
        operator: f.operator,
        value: f.value,
        field: f.field,
        logicOperator: f.logicOperator,
        sortIndex: f.sortIndex, // Include sortIndex for complete representation
      })),
    );
  }, [filters.values]);

  const isFilteringActive =
    Boolean(debouncedSearchText) || filterMode !== 'all' || filters.appliedCount > 0;

  // Reset only when these controls change. Strict Mode replays effects in dev
  // with the same inputs, and that replay must not clear an initial deep link.
  const previousResultSetControlsRef = useRef({
    filterMode,
    debouncedSearchText,
    appliedFiltersString,
  });

  // Add a ref to track the current evalId to compare with new values
  const previousEvalIdRef = useRef<string | null>(null);

  // Reset pagination when evalId changes. Do not mark previousEvalIdRef here to
  // allow the fetch effect to skip the first fetch after an eval switch.
  React.useEffect(() => {
    if (evalId !== previousEvalIdRef.current) {
      // Use functional update to avoid stale closure over pagination state
      setPagination((prev) => ({ pageIndex: 0, pageSize: prev.pageSize }));

      // Don't fetch here - the parent component (Eval.tsx) is responsible
      // for the initial data load when changing evalId
    }
  }, [evalId]);

  // Eval owns the initial request. Later requests follow pagination and result filters.
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing the eval or the router alone must not fetch a second page.
  React.useEffect(() => {
    const previous = previousResultSetControlsRef.current;
    if (
      previous.filterMode !== filterMode ||
      previous.debouncedSearchText !== debouncedSearchText ||
      previous.appliedFiltersString !== appliedFiltersString
    ) {
      previousResultSetControlsRef.current = {
        filterMode,
        debouncedSearchText,
        appliedFiltersString,
      };
      clearRowDeepLink();
      if (pagination.pageIndex !== 0) {
        // Fetch once the page reset takes effect, skipping the stale offset.
        setPagination((prev) => ({ ...prev, pageIndex: 0 }));
        return;
      }
    }

    if (!evalId) {
      return;
    }

    // Skip fetching if this is the first render for a new evalId
    // Data should already be loaded by Eval.tsx
    if (pagination.pageIndex === 0 && evalId !== previousEvalIdRef.current) {
      previousEvalIdRef.current = evalId;
      return;
    }

    fetchEvalData(evalId, {
      pageIndex: pagination.pageIndex,
      pageSize: pagination.pageSize,
      filterMode,
      searchText: debouncedSearchText,
      filters: filters.values.filter(isFilterApplied),
    });
  }, [
    // evalId is NOT in the dependency array
    pagination.pageIndex,
    pagination.pageSize,
    filterMode,
    comparisonEvalIds,
    debouncedSearchText,
    fetchEvalData,
    appliedFiltersString, // Use the stable string representation instead of filters.values
    // Removed filters.appliedCount since appliedFiltersString covers it
  ]);

  const columnHelper = React.useMemo(() => createColumnHelper<EvaluateTableRow>(), []);

  const variableColumns = React.useMemo(() => {
    if (head.vars.length > 0) {
      return [
        columnHelper.group({
          id: 'vars',
          header: () => <span className="font-bold">Variables</span>,
          columns: head.vars.map((varName, idx) =>
            columnHelper.accessor((row: EvaluateTableRow) => row.vars[idx], {
              id: `Variable ${idx + 1}`,
              header: () => (
                <TableHeader text={varName} maxLength={maxTextLength} className="font-bold" />
              ),
              cell: (info: CellContext<EvaluateTableRow, string>) =>
                renderVariableCell({
                  info,
                  varName,
                  injectVarName,
                  maxTextLength,
                  renderMarkdown,
                }),
              size: variableColumnSizes[idx],
            }),
          ),
        }),
      ];
    }
    return [];
  }, [columnHelper, head.vars, maxTextLength, renderMarkdown, injectVarName, variableColumnSizes]);

  // Extract transformDisplayVars from output metadata (used by per-turn layer transforms like indirect-web-pwn)
  const transformDisplayVarsColumns = React.useMemo(() => {
    if (transformDisplayVarKeys.length === 0) {
      return [];
    }

    return [
      columnHelper.group({
        id: 'transformDisplayVars',
        header: () => <span className="font-bold">Variables</span>,
        columns: transformDisplayVarKeys.map((varName) =>
          columnHelper.accessor(
            (row: EvaluateTableRow) => {
              // Get the value from the first output's transformDisplayVars
              const output = row.outputs?.[0];
              const transformVars = output?.metadata?.transformDisplayVars as
                | Record<string, string>
                | undefined;
              return transformVars?.[varName] || '';
            },
            {
              id: `TransformVar_${varName}`,
              header: () => (
                <TableHeader
                  text={varName.replace(/^__/, '')} // Remove __ prefix for display
                  maxLength={maxTextLength}
                  className="font-bold"
                />
              ),
              cell: (info: CellContext<EvaluateTableRow, string>) => {
                const value = info.getValue();
                return (
                  <div className="cell">
                    <TruncatedText text={value} maxLength={maxTextLength} />
                  </div>
                );
              },
              size: transformDisplayVarColumnSizes[varName],
            },
          ),
        ),
      }),
    ];
  }, [columnHelper, maxTextLength, transformDisplayVarColumnSizes, transformDisplayVarKeys]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  const promptColumns = React.useMemo(() => {
    return [
      columnHelper.group({
        id: 'prompts',
        header: () => <span className="font-bold">Outputs</span>,
        columns: head.prompts.map((prompt, idx) =>
          columnHelper.accessor((row: EvaluateTableRow) => row.outputs[idx], {
            id: `Prompt ${idx + 1}`,
            header: () => (
              <PromptColumnHeader
                prompt={prompt}
                idx={idx}
                filteredMetrics={filteredMetrics?.[idx]}
                showStats={showStats}
                isRedteam={isRedteam}
                config={config}
                maxTextLength={maxTextLength}
                setFilterMode={setFilterMode}
                setCustomMetricsDialogOpen={setCustomMetricsDialogOpen}
              />
            ),
            cell: (info: CellContext<EvaluateTableRow, EvaluateTableOutput>) => {
              const { index, original } = info.row;
              const output = info.getValue();
              return output ? (
                <ErrorBoundary
                  name={`EvalOutputCell-${index}-${idx}`}
                  fallback={
                    <div style={{ padding: '20px', color: 'red', fontSize: '12px' }}>
                      Error loading cell
                    </div>
                  }
                >
                  <EvalOutputCell
                    output={output}
                    maxTextLength={maxTextLength}
                    rowIndex={original.testIdx ?? index}
                    rowPositionIndex={rowPositionOffset + index}
                    promptIndex={idx}
                    onRating={handleRating.bind(null, index, idx, output.id)}
                    firstOutput={original.outputs[0]}
                    showDiffs={filterMode === 'different' && visiblePromptCount > 1}
                    searchText={debouncedSearchText}
                    showStats={showStats}
                    isRedteam={isRedteam}
                    evaluationId={evalId || undefined}
                    testCaseId={original.test?.metadata?.testCaseId || output.id}
                  />
                </ErrorBoundary>
              ) : (
                <div className="cell" aria-label="No output for this prompt" />
              );
            },
            size: PROMPT_COLUMN_SIZE_PX,
          }),
        ),
      }),
    ];
  }, [
    body.length,
    config?.providers,
    columnHelper,
    filterMode,
    filteredMetrics,
    rowPositionOffset,
    handleRating,
    head,
    head.prompts,
    isRedteam,
    maxTextLength,
    debouncedSearchText,
    showStats,
    filters.appliedCount,
  ]);

  const descriptionColumn = React.useMemo(() => {
    if (hasDescriptionColumn) {
      return {
        accessorFn: (row: EvaluateTableRow) => row.test.description || '',
        id: 'description',
        header: () => <span className="font-bold">Description</span>,
        cell: (info: CellContext<EvaluateTableRow, unknown>) => (
          <div className="cell">
            <TruncatedText text={String(info.getValue())} maxLength={maxTextLength} />
          </div>
        ),
        size: descriptionColumnSize,
      };
    }
    return null;
  }, [descriptionColumnSize, hasDescriptionColumn, maxTextLength]);

  const columns = React.useMemo(() => {
    const cols: ColumnDef<EvaluateTableRow, unknown>[] = [];
    if (descriptionColumn) {
      cols.push(descriptionColumn);
    }
    cols.push(...variableColumns, ...transformDisplayVarsColumns, ...promptColumns);
    return cols;
  }, [descriptionColumn, variableColumns, transformDisplayVarsColumns, promptColumns]);

  const pageCount = Math.ceil(filteredResultsCount / pagination.pageSize);

  const reactTable = useReactTable({
    data: body,
    columns,
    columnResizeMode: 'onChange',
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    pageCount,
    state: {
      columnVisibility,
      columnSizing,
      pagination,
    },
    onColumnSizingChange: setColumnSizing,
    enableColumnResizing: true,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    const params = parseQueryParams(window.location.search);
    const detailsHashTarget = parseEvalOutputPromptHash(window.location.hash);
    const rowId = params['rowId'];
    const rowIndexFromQuery =
      rowId && Number.isInteger(Number(rowId)) ? Number(rowId) - 1 : undefined;
    // Copied detail links carry both forms:
    // - `rowId` is the filtered-table position used to resolve the correct page.
    // - the hash keeps the stable test/prompt identity so stale rows do not open dialogs.
    //
    // The hash encodes the row's GLOBAL test index, not its position within the
    // currently filtered/searched table. When a filter or search is active, that global
    // index does not map to a filtered-table page, so paging by it would land on the
    // wrong page. In that case require `rowId` (the explicit filtered position) for page
    // resolution; the dialog can still open via the hash if the target row happens to be
    // on the current page.
    const requestedRowIndex =
      rowIndexFromQuery ?? (isFilteringActive ? undefined : detailsHashTarget?.rowIndex);

    if (requestedRowIndex !== undefined && filteredResultsCount > 0) {
      const rowIndex = Math.max(0, Math.min(requestedRowIndex, filteredResultsCount - 1));

      let hasScrolled = false;

      const rowPageIndex = Math.floor(rowIndex / pagination.pageSize);

      const maxPageIndex = pageCount - 1;
      const safeRowPageIndex = Math.min(rowPageIndex, maxPageIndex);

      if (pagination.pageIndex !== safeRowPageIndex) {
        setPagination((prev) => ({
          ...prev,
          pageIndex: safeRowPageIndex,
        }));
      }

      const scrollToRow = () => {
        if (hasScrolled) {
          return;
        }

        const localRowIndex = rowIndex % pagination.pageSize;
        const rowElement = document.querySelector(`#row-${localRowIndex}`);

        if (rowElement) {
          hasScrolled = true;

          requestAnimationFrame(() => {
            rowElement.scrollIntoView({
              behavior: 'smooth',
              block: 'nearest',
            });
          });
        }
      };

      const tableContainer = document.getElementById('results-table-container') || document.body;

      const observer = new MutationObserver(() => {
        if (hasScrolled) {
          observer.disconnect();
          return;
        }

        const localRowIndex = rowIndex % pagination.pageSize;
        const rowElement = document.querySelector(`#row-${localRowIndex}`);
        if (rowElement) {
          scrollToRow();
          observer.disconnect();
        }
      });

      observer.observe(tableContainer, {
        childList: true,
        subtree: true,
      });

      const timeoutId = setTimeout(() => {
        if (!hasScrolled) {
          console.warn('Timeout reached while waiting for row to be rendered');
          observer.disconnect();
        }
      }, 5000);

      return () => {
        observer.disconnect();
        clearTimeout(timeoutId);
      };
    }
  }, [
    pagination.pageIndex,
    pagination.pageSize,
    reactTable,
    filteredResultsCount,
    locationHash,
    debouncedSearchText,
    filterMode,
    appliedFiltersString,
    filters.appliedCount,
  ]);

  // Use TanStack Table's built-in method to calculate total width of visible columns.
  // This automatically handles both column visibility changes and user-initiated column resizing.
  const tableWidth = reactTable.getTotalSize();

  // Keep the standalone header and the scrollable table body aligned in both directions.
  const headerScrollRef = useRef<HTMLDivElement>(null);

  // Detect if there's minimal scroll room - in this case, disable height collapse
  // to prevent jitter feedback loop (height change affects scroll position)
  const [hasMinimalScrollRoom, setHasMinimalScrollRoom] = React.useState(false);

  const checkScrollRoom = React.useCallback(() => {
    const scrollRoom = document.documentElement.scrollHeight - window.innerHeight;
    setHasMinimalScrollRoom(scrollRoom < 150);
  }, []);

  useEffect(() => {
    checkScrollRoom();
    window.addEventListener('resize', checkScrollRoom);
    // Re-check after initial render
    const timeoutId = setTimeout(checkScrollRoom, 100);

    return () => {
      window.removeEventListener('resize', checkScrollRoom);
      clearTimeout(timeoutId);
    };
  }, [checkScrollRoom]);

  // Re-check scroll room when content changes (filtered results count affects page height)
  // biome-ignore lint/correctness/useExhaustiveDependencies: filteredResultsCount is intentionally used as a trigger to re-check scroll room when the number of rows changes
  useEffect(() => {
    checkScrollRoom();
  }, [filteredResultsCount, checkScrollRoom]);

  useEffect(() => {
    if (!tableRef.current || !headerScrollRef.current) {
      return;
    }

    const tableContainer = tableRef.current;
    const headerContainer = headerScrollRef.current;

    const syncScrollLeft = (source: HTMLDivElement, target: HTMLDivElement) => {
      if (target.scrollLeft !== source.scrollLeft) {
        target.scrollLeft = source.scrollLeft;
      }
    };

    const handleTableScroll = () => {
      syncScrollLeft(tableContainer, headerContainer);
    };

    const handleHeaderScroll = () => {
      syncScrollLeft(headerContainer, tableContainer);
    };

    tableContainer.addEventListener('scroll', handleTableScroll, { passive: true });
    headerContainer.addEventListener('scroll', handleHeaderScroll, { passive: true });

    // Initial sync
    handleTableScroll();
    // Keep in sync on resize
    window.addEventListener('resize', handleTableScroll);

    return () => {
      tableContainer.removeEventListener('scroll', handleTableScroll);
      headerContainer.removeEventListener('scroll', handleHeaderScroll);
      window.removeEventListener('resize', handleTableScroll);
    };
  }, []);

  const [customMetricsDialogOpen, setCustomMetricsDialogOpen] = React.useState(false);

  return (
    // NOTE: It's important that the JSX Fragment is the top-level element within the DOM tree
    // of this component. This ensures that the pagination footer is always pinned to the bottom
    // of the viewport (because the parent container is a flexbox).
    <>
      {isFilteringActive && !isFetching && filteredResultsCount > 0 && filteredMetrics === null && (
        <p role="status" className="text-sm text-muted-foreground">
          Filtered metrics are unavailable. Column summaries show totals for the full evaluation.
        </p>
      )}
      {filteredResultsCount === 0 && !isFetching && isFilteringActive && (
        <div className="p-5 text-center bg-black/[0.03] dark:bg-white/[0.03] rounded my-5">
          <p>No results found for the current filters.</p>
        </div>
      )}
      <div className="h-4" />
      <ResultsTableHeader
        reactTable={reactTable}
        tableWidth={tableWidth}
        maxTextLength={maxTextLength}
        wordBreak={wordBreak}
        headerScrollRef={headerScrollRef}
        stickyHeader={stickyHeader}
        setStickyHeader={setStickyHeader}
        hasMinimalScrollRoom={hasMinimalScrollRoom}
        zoom={zoom}
      />
      <div
        id="results-table-container"
        style={{
          zoom,
          borderTopWidth: '1px',
          borderTopStyle: 'solid',
          borderColor: 'var(--border-color)',
          // Grow vertically into any empty space; this applies when total number of evals is so few that the table otherwise
          // won't extend to the bottom of the viewport.
          flexGrow: 1,
          minHeight: 0,
          position: 'relative',
        }}
        ref={tableRef}
      >
        <div
          className={cn(
            'absolute inset-0 flex items-center justify-center bg-background/70 z-20 transition-opacity duration-300 backdrop-blur-[2px]',
            isFetching ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none',
          )}
        >
          <Spinner className="size-[60px]" />
        </div>
        <table
          className={`results-table firefox-fix ${maxTextLength <= 25 ? 'compact' : ''}`}
          style={{
            wordBreak,
            width: `${tableWidth}px`,
          }}
        >
          <ResultsTableColumnGroup reactTable={reactTable} />
          <tbody>
            {reactTable.getRowModel().rows.map((row) => (
              <ResultsTableBodyRow
                key={row.id}
                row={row}
                pageSize={pagination.pageSize}
                headVars={head.vars}
                injectVarName={injectVarName}
                maxTextLength={maxTextLength}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div className="pagination sticky bottom-0 z-10 flex w-screen shrink-0 flex-col items-stretch gap-3 border-t border-border bg-background px-4 py-2 shadow-lg -mx-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-4">
        <div>
          Showing{' '}
          {filteredResultsCount === 0 ? (
            <span className="font-semibold">0</span>
          ) : (
            <>
              <span className="font-semibold">
                {pagination.pageIndex * pagination.pageSize + 1}
              </span>{' '}
              to{' '}
              <span className="font-semibold">
                {Math.min((pagination.pageIndex + 1) * pagination.pageSize, filteredResultsCount)}
              </span>{' '}
              of <span className="font-semibold">{filteredResultsCount}</span>
            </>
          )}{' '}
          results
        </div>

        {filteredResultsCount > 0 && (
          <div>
            Page{' '}
            <span className="font-semibold">{reactTable.getState().pagination.pageIndex + 1}</span>{' '}
            of <span className="font-semibold">{pageCount}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {/* PAGE SIZE SELECTOR */}
          <div className="flex items-center gap-2">
            <span className="whitespace-nowrap">Results per page:</span>
            <Select
              value={String(filteredResultsCount <= 10 ? 10 : pagination.pageSize)}
              onValueChange={(value) => {
                clearRowDeepLink();
                setPagination((prev) => ({
                  ...prev,
                  pageIndex: 0,
                  pageSize: Number(value),
                }));
                window.scrollTo(0, 0);
              }}
              disabled={filteredResultsCount <= 10}
            >
              <SelectTrigger aria-label="Results per page" className="w-20 h-8">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAGE_SIZE_OPTIONS.map((size, idx) => (
                  <SelectItem
                    key={size}
                    value={String(size)}
                    disabled={filteredResultsCount <= (PAGE_SIZE_OPTIONS[idx - 1] ?? 0)}
                  >
                    {size}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* PAGE NAVIGATOR */}
          <div
            className={cn(
              'flex items-center gap-2',
              pageCount <= 1 && 'opacity-50 pointer-events-none',
            )}
          >
            <span className="whitespace-nowrap">Go to:</span>
            <NumberInput
              value={pagination.pageIndex + 1}
              onChange={(v) => {
                const page = v === undefined ? null : v - 1;
                if (page !== null && page >= 0 && page < pageCount) {
                  setPagination((prev) => ({
                    ...prev,
                    pageIndex: Math.min(Math.max(page, 0), pageCount - 1),
                  }));
                  clearRowDeepLink();
                }
              }}
              className="w-[60px] h-8 text-center"
              aria-label="Go to page"
              min={1}
              max={pageCount || 1}
              disabled={pageCount === 1}
            />
          </div>

          {/* PAGE NAVIGATION BUTTONS */}
          <div className="flex">
            <Button
              variant="outline"
              size="icon"
              className="rounded-r-none"
              aria-label="Previous page"
              onClick={() => {
                setPagination((prev) => ({
                  ...prev,
                  pageIndex: Math.max(prev.pageIndex - 1, 0),
                }));
                clearRowDeepLink();
                window.scrollTo(0, 0);
              }}
              disabled={reactTable.getState().pagination.pageIndex === 0}
            >
              <ArrowLeft className="size-4" />
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="rounded-l-none -ml-px"
              aria-label="Next page"
              onClick={() => {
                setPagination((prev) => ({
                  ...prev,
                  pageIndex: Math.min(prev.pageIndex + 1, pageCount - 1),
                }));
                clearRowDeepLink();
                window.scrollTo(0, 0);
              }}
              disabled={reactTable.getState().pagination.pageIndex + 1 >= pageCount}
            >
              <ArrowRight className="size-4" />
            </Button>
          </div>
        </div>
      </div>
      <CustomMetricsDialog
        open={customMetricsDialogOpen}
        onClose={() => setCustomMetricsDialogOpen(false)}
      />
    </>
  );
}

export default React.memo(ResultsTable);
