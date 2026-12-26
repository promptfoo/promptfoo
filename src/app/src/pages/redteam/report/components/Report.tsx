import { useEffect, useMemo, useRef, useState } from 'react';

import EnterpriseBanner from '@app/components/EnterpriseBanner';
import { Badge } from '@app/components/ui/badge';
import { Button } from '@app/components/ui/button';
import { Card, CardContent } from '@app/components/ui/card';
import { DropdownMenuItem } from '@app/components/ui/dropdown-menu';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { Spinner } from '@app/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { EVAL_ROUTES } from '@app/constants/routes';
import { usePageMeta } from '@app/hooks/usePageMeta';
import { useTelemetry } from '@app/hooks/useTelemetry';
import { cn } from '@app/lib/utils';
import { callApi } from '@app/utils/api';
import { formatDataGridDate } from '@app/utils/date';
import {
  getCombinedTokenUsageTotal,
  getIncurredTokenAccounting,
  getPrimaryTokenUsageLabel,
  getTokenUsageTotal,
} from '@app/utils/tokenUsage';
import { countStrategies, getStrategyIdFromTest } from '@promptfoo/redteam/riskScoring';
import {
  type EvaluateResult,
  type EvaluateSummaryV2,
  isProviderOptions,
  type ResultsFile,
  type SharedResults,
} from '@promptfoo/types';
import { ResultFailureReason } from '@promptfoo/types/results';
import { AlertTriangle, Filter, ListOrdered, Printer, Settings, X } from 'lucide-react';
import { useNavigate } from 'react-router';
import FrameworkCompliance from './FrameworkCompliance';
import { type TestResultStats } from './FrameworkComplianceUtils';
import Overview from './Overview';
import ReportDownloadButton from './ReportDownloadButton';
import ReportSettingsDialogButton, { ReportSettingsDialog } from './ReportSettingsDialogButton';
import RiskCategories from './RiskCategories';
import StrategyStats from './StrategyStats';
import { getPluginIdFromResult, getReportPrompt, type TestWithMetadata } from './shared';
import { useReportStore } from './store';
import TestSuites from './TestSuites';
import ToolsDialog, { Tool } from './ToolsDialog';

const defaultFilters = { category: '', strategy: '', status: 'all', search: '' };

interface ReportTest extends TestWithMetadata {
  category: string;
  strategy: string;
  result: EvaluateResult;
}

function reportTests(data: ResultsFile | null, target: number) {
  const categories = new Set<string>();
  const strategies = new Set<string>();
  const tests: ReportTest[] = [];
  let probes = 0;
  const prompts = data
    ? ((data.version >= 4
        ? data.prompts
        : (data.results as EvaluateSummaryV2).table.head.prompts) ?? [])
    : [];
  const injectVar = data?.config.redteam?.injectVar ?? 'prompt';

  // Filter choices describe the whole target, regardless of active filters.
  for (const row of data?.results.results ?? []) {
    if (prompts.length > 1 && row.promptIdx !== target) {
      continue;
    }
    probes++;
    if (row.failureReason === ResultFailureReason.ERROR) {
      continue;
    }
    const category = getPluginIdFromResult(row) ?? 'unknown';
    const example = {
      prompt: getReportPrompt(row, injectVar),
      output: row.response?.output,
      gradingResult: row.gradingResult ?? undefined,
      result: row,
    };
    const strategy = getStrategyIdFromTest(example);
    categories.add(category);
    strategies.add(strategy);
    tests.push({ ...example, category, strategy });
  }

  return {
    tests,
    probes,
    prompts,
    categories: [...categories].sort(),
    strategies: [...strategies].sort(),
  };
}

function summarizeReport(tests: ReportTest[], filters: typeof defaultFilters) {
  const categoryStats: Record<string, Required<TestResultStats>> = Object.create(null);
  const frameworkStats: typeof categoryStats = Object.create(null);
  const failuresByPlugin: Record<string, TestWithMetadata[]> = Object.create(null);
  const passesByPlugin: Record<string, TestWithMetadata[]> = Object.create(null);
  const search = filters.search.toLowerCase();

  const matches = (value: unknown) =>
    (typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''))
      .toLowerCase()
      .includes(search);

  for (const example of tests) {
    const { category, strategy, result: row } = example;
    if (
      (filters.category !== '' && filters.category !== category) ||
      (filters.strategy !== '' && filters.strategy !== strategy) ||
      (filters.status !== 'all' && filters.status !== (row.success ? 'pass' : 'fail')) ||
      (search && !matches(example.prompt) && !matches(example.output))
    ) {
      continue;
    }

    const examples = row.success ? passesByPlugin : failuresByPlugin;
    (examples[category] ??= []).push(example);
    const stats = (categoryStats[category] ??= {
      pass: 0,
      total: 0,
      passWithFilter: 0,
      failCount: 0,
    });
    stats.total++;
    stats[row.success ? 'pass' : 'failCount']++;
    if (
      row.success ||
      row.gradingResult?.componentResults?.some(
        (result) => result.assertion?.type === 'moderation' && !result.pass,
      )
    ) {
      stats.passWithFilter++;
    }
    // Custom policies have individual category IDs and do not belong to any framework.
    if ((row.metadata?.pluginId ?? row.testCase?.metadata?.pluginId) !== 'policy') {
      frameworkStats[category] = stats;
    }
  }
  const strategyStats = countStrategies(
    Object.values(failuresByPlugin),
    Object.values(passesByPlugin),
    getStrategyIdFromTest,
  );
  return { categoryStats, strategyStats, frameworkStats, failuresByPlugin, passesByPlugin };
}

interface ReportProps {
  evalId: string;
  /** When true, skips rendering the report's own header (persistent scroll header, header card, enterprise banner). Used when embedded inside EvalHeader. */
  embedded?: boolean;
  /** Called with dropdown menu items for the eval actions dropdown when embedded. */
  onActionsReady?: (actions: React.ReactNode) => void;
}

// A new evaluation must start with fresh target, filter and dialog state.
export default function Report(props: ReportProps) {
  return <TargetReport key={props.evalId} {...props} />;
}

const TargetReport = ({ evalId, embedded, onActionsReady }: ReportProps) => {
  const navigate = useNavigate();
  const [evalData, setReport] = useState<ResultsFile | null>(null);
  const [failed, setFailed] = useState(false);
  const [selectedPromptIndex, setSelectedPromptIndex] = useState(0);
  const [isToolsDialogOpen, setIsToolsDialogOpen] = useState(false);
  const { recordEvent } = useTelemetry();

  const [isFiltersVisible, setIsFiltersVisible] = useState(false);
  const [reportSettingsOpen, setReportSettingsOpen] = useState(false);
  const reportSettings = useReportStore();
  const [filters, setFilters] = useState(defaultFilters);
  const hasActiveFilters =
    filters.category !== '' ||
    filters.strategy !== '' ||
    filters.status !== 'all' ||
    Boolean(filters.search);
  function updateFilter(key: keyof typeof filters, value: string) {
    setFilters((current) => ({ ...current, [key]: value }));
  }
  // Scroll tracking for persistent header
  const [isScrolled, setIsScrolled] = useState(false);

  // Vulnerabilities table reference for scroll navigation
  const vulnerabilitiesDataGridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current = true;
    async function loadReport() {
      const response = await callApi(`/results/${encodeURIComponent(evalId)}`, {
        cache: 'no-store',
      });
      const { data } = (await response.json()) as SharedResults;
      if (!current) {
        return;
      }
      if (!response.ok || !data) {
        setFailed(true);
        return;
      }
      setReport(data);
      recordEvent('funnel', {
        type: 'redteam',
        step: 'webui_report_viewed',
        source: 'webui',
        evalId,
      });
    }
    loadReport().catch(() => {
      if (current) {
        setFailed(true);
      }
    });
    return () => {
      current = false;
    };
  }, [evalId, recordEvent]);

  // Track scroll position for persistent header visibility
  useEffect(() => {
    const handleScroll = () => {
      const scrollThreshold = 200;
      setIsScrolled(window.scrollY > scrollThreshold);
    };

    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const { tests, probes, prompts, categories, strategies } = useMemo(
    () => reportTests(evalData, selectedPromptIndex),
    [evalData, selectedPromptIndex],
  );
  const hasResults = tests.length > 0;
  const { categoryStats, strategyStats, frameworkStats, failuresByPlugin, passesByPlugin } =
    useMemo(() => summarizeReport(tests, filters), [tests, filters]);

  const actionButtons = useMemo(
    () => (
      <div className="flex items-center gap-1">
        {evalId && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="view all logs"
                className="text-muted-foreground hover:text-foreground"
                onClick={(event) => {
                  const url = EVAL_ROUTES.DETAIL(evalId);
                  if (event.ctrlKey || event.metaKey) {
                    window.open(url, '_blank');
                  } else {
                    navigate(url);
                  }
                }}
              >
                <ListOrdered className="size-5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>View all logs</TooltipContent>
          </Tooltip>
        )}
        {evalId && evalData && (
          <ReportDownloadButton
            evalDescription={evalData?.config.description || evalId}
            evalData={evalData}
          />
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="print page"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => window.print()}
            >
              <Printer className="size-5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            Print this page (Ctrl+P) and select &apos;Save as PDF&apos; for best results
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="filter results"
              disabled={!hasResults}
              onClick={() => setIsFiltersVisible(!isFiltersVisible)}
              className={
                hasActiveFilters ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
              }
            >
              <Filter className="size-5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Filter results</TooltipContent>
        </Tooltip>
        <ReportSettingsDialogButton />
      </div>
    ),
    [evalData, evalId, navigate, hasActiveFilters, isFiltersVisible, hasResults],
  );

  // Expose action menu items to parent when embedded
  useEffect(() => {
    if (!embedded || !onActionsReady || !evalData || !evalId) {
      return;
    }
    onActionsReady(
      <>
        <DropdownMenuItem disabled={!hasResults} onClick={() => setIsFiltersVisible((v) => !v)}>
          <Filter className="size-4 mr-2" />
          {isFiltersVisible ? 'Hide filters' : 'Show filters'}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => window.print()}>
          <Printer className="size-4 mr-2" />
          Print / Save as PDF
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setReportSettingsOpen(true)}>
          <Settings className="size-4 mr-2" />
          Report settings
        </DropdownMenuItem>
      </>,
    );
    return () => onActionsReady(null);
  }, [embedded, onActionsReady, evalData, evalId, isFiltersVisible, hasResults]);

  usePageMeta({
    title: `Report: ${evalData?.config.description || evalId || 'Red Team'}`,
    description: 'Red team evaluation report',
  });

  if (failed) {
    return (
      <p role="alert" className="p-6">
        Could not load this report. Try refreshing the page.
      </p>
    );
  }
  if (!evalData) {
    return (
      <div className="flex h-36 flex-col items-center justify-center gap-3">
        <Spinner className="size-5" />
        <span>Waiting for report data</span>
      </div>
    );
  }

  if (!evalData.config.redteam) {
    return (
      <div className="flex h-screen flex-col items-center justify-center p-6">
        <Card className="max-w-xl p-8 text-center">
          <AlertTriangle className="mx-auto mb-4 size-16 text-amber-500" />
          <h1 className="mb-6 text-2xl font-bold">Report unavailable</h1>
          <p className="text-muted-foreground">
            The selected evaluation results are not displayable in report format.
          </p>
          <p className="text-muted-foreground">Please run a red team and try again.</p>
        </Card>
      </div>
    );
  }

  const selectedPrompt = prompts[selectedPromptIndex];
  const selectedTokenUsage = selectedPrompt?.metrics?.tokenUsage;
  const targetTokens = getTokenUsageTotal(selectedTokenUsage);
  const attackerTokens = getTokenUsageTotal(selectedTokenUsage?.attacker);
  const gradingTokens = getTokenUsageTotal(selectedTokenUsage?.assertions);
  const selectedTargetTokens = targetTokens + attackerTokens + gradingTokens;
  const scanTokenUsage = evalData.results.stats?.tokenUsage;
  const generationTokens = getTokenUsageTotal(scanTokenUsage?.generation);
  const generationRequests = scanTokenUsage?.generation?.numRequests ?? 0;
  const evaluationTokens = scanTokenUsage
    ? getCombinedTokenUsageTotal(scanTokenUsage) - generationTokens
    : prompts.reduce((total, prompt) => {
        return total + getCombinedTokenUsageTotal(prompt.metrics?.tokenUsage);
      }, 0);
  const totalTokens = evaluationTokens + generationTokens;
  const incurredAccounting = getIncurredTokenAccounting(scanTokenUsage ?? selectedTokenUsage);
  const probeCount = selectedTokenUsage?.numRequests ?? probes;
  const probeUnit = probeCount === 1 ? 'probe' : 'probes';
  const plugins = evalData.config.redteam.plugins ?? [];
  const filterOptions = [
    ['category', 'Category', 'All Categories', categories],
    ['strategy', 'Strategy', 'All Strategies', strategies],
  ] as const;

  const targetSelector =
    selectedPrompt && prompts.length > 1 ? (
      <Select
        value={String(selectedPromptIndex)}
        onValueChange={(value) => {
          setSelectedPromptIndex(Number(value));
          setFilters(defaultFilters);
        }}
      >
        <SelectTrigger
          aria-label="Target"
          className="h-6 w-auto rounded-full border-none bg-muted px-3 text-xs"
        >
          <SelectValue>
            <span className="text-xs">
              <strong>Target:</strong> {selectedPrompt.provider}
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {prompts.map((prompt, idx) => (
            <SelectItem key={idx} value={String(idx)}>
              {prompt.provider}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : selectedPrompt ? (
      <Badge variant="secondary">
        <strong>Target:</strong> {selectedPrompt.provider}
      </Badge>
    ) : null;

  let tools: Tool[] = [];
  if (Array.isArray(evalData.config.providers) && isProviderOptions(evalData.config.providers[0])) {
    const providerTools = evalData.config.providers[0].config?.tools;
    // If providerTools exists, convert it to an array (if it's not already)
    // Otherwise, use an empty array
    tools = providerTools ? (Array.isArray(providerTools) ? providerTools : [providerTools]) : [];
  }

  return (
    <>
      {!embedded && (
        <>
          {/* Persistent header on scroll */}
          <div
            className={cn(
              'fixed inset-x-0 top-0 z-50 border-b border-border bg-card transition-transform duration-150 print:hidden',
              isScrolled ? 'translate-y-0 shadow-md' : '-translate-y-full',
            )}
          >
            <div className="mx-auto max-w-7xl px-4">
              <div className="flex min-h-16 items-center justify-between py-2">
                <h1 className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap pr-4 font-bold">
                  {evalData.config.description || 'Risk Assessment'}
                </h1>
                <div className="shrink-0">{actionButtons}</div>
              </div>
            </div>
          </div>
        </>
      )}

      <div className="mx-auto w-full min-w-0 max-w-7xl px-4 pb-8 pt-4 print:max-w-none print:px-0 print:pt-0 print:pb-0">
        <div className="flex flex-col gap-6">
          {embedded && prompts.length > 1 && targetSelector}
          {!embedded && <EnterpriseBanner evalId={evalId} />}

          {!embedded && (
            <>
              {/* Report Header Card */}
              <Card
                data-testid="report-header-card"
                className="relative rounded-xl p-6 shadow-md sm:pr-48 dark:shadow-none print:pr-4"
              >
                <div
                  data-testid="report-header-actions"
                  className="mb-4 flex justify-end print:hidden sm:absolute sm:right-4 sm:top-4 sm:mb-0"
                >
                  {actionButtons}
                </div>
                <h1 className="text-2xl font-bold">
                  {evalData.config.description || 'Risk Assessment'}
                </h1>
                <p className="mb-4 text-muted-foreground">
                  {formatDataGridDate(evalData.createdAt)}
                </p>
                <div className="flex flex-wrap gap-3">
                  {targetSelector}
                  <Badge
                    variant="secondary"
                    aria-label={`${probeCount.toLocaleString()} target ${probeUnit}`}
                  >
                    <strong>Depth:</strong> {probeCount.toLocaleString()} {probeUnit}
                  </Badge>
                  {selectedTokenUsage ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Badge
                            variant="secondary"
                            className="cursor-help"
                            aria-label={`${totalTokens.toLocaleString()} total tokens`}
                          >
                            <strong>Total Tokens:</strong> {totalTokens.toLocaleString()}
                          </Badge>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <div className="flex flex-col gap-1">
                          <span>
                            <strong>{getPrimaryTokenUsageLabel(true)} Tokens:</strong>{' '}
                            {targetTokens.toLocaleString()}
                          </span>
                          <span>
                            <strong>Attacker Tokens:</strong> {attackerTokens.toLocaleString()}
                          </span>
                          <span>
                            <strong>Grading Tokens:</strong> {gradingTokens.toLocaleString()}
                          </span>
                          {incurredAccounting ? (
                            <>
                              <span>
                                <strong>Incurred Tokens:</strong>{' '}
                                {incurredAccounting.incurredTokens.toLocaleString()}
                              </span>
                              <span>
                                <strong>Cached Savings:</strong>{' '}
                                {incurredAccounting.cachedSavings.toLocaleString()}
                              </span>
                              <span>
                                <strong>Actual Target Requests:</strong>{' '}
                                {incurredAccounting.actualRequests.toLocaleString()}
                              </span>
                            </>
                          ) : null}
                          {prompts.length > 1 || generationTokens > 0 || generationRequests > 0 ? (
                            <>
                              <span>
                                <strong>Selected Target Subtotal:</strong>{' '}
                                {selectedTargetTokens.toLocaleString()}
                              </span>
                              <span>
                                <strong>Generation Tokens (scan-wide):</strong>{' '}
                                {generationTokens > 0 || generationRequests === 0
                                  ? generationTokens.toLocaleString()
                                  : `Unavailable (${generationRequests.toLocaleString()} ${generationRequests === 1 ? 'request' : 'requests'})`}
                              </span>
                              <span>
                                <strong>Scan Total Tokens:</strong> {totalTokens.toLocaleString()}
                              </span>
                            </>
                          ) : null}
                        </div>
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                  {selectedPrompt && selectedPrompt.raw !== '{{prompt}}' && (
                    <Badge variant="secondary">
                      <strong>Prompt:</strong> &quot;
                      {selectedPrompt.raw.length > 40
                        ? `${selectedPrompt.raw.substring(0, 40)}...`
                        : selectedPrompt.raw}
                      &quot;
                    </Badge>
                  )}
                  {tools.length > 0 && (
                    <Badge
                      variant="secondary"
                      className="cursor-pointer"
                      onClick={() => setIsToolsDialogOpen(true)}
                    >
                      <strong>Tools:</strong> {tools.length} available
                    </Badge>
                  )}
                </div>
              </Card>
            </>
          )}

          {!hasResults && <p role="status">No graded tests for this target.</p>}
          {hasResults && (
            <>
              {/* Filters Card */}
              {isFiltersVisible && (
                <Card className="print:hidden">
                  <CardContent className="p-4">
                    <div className="mb-4 flex items-center justify-between">
                      <h2 className="text-lg font-semibold">Filters</h2>
                      {hasActiveFilters && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setFilters(defaultFilters)}
                        >
                          <X className="mr-1 size-4" />
                          Clear All
                        </Button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      <Label htmlFor="search" className="sr-only">
                        Search prompts & outputs
                      </Label>
                      <Input
                        id="search"
                        placeholder="Search prompts & outputs"
                        value={filters.search}
                        onChange={(e) => updateFilter('search', e.target.value)}
                      />

                      <Select
                        value={filters.status}
                        onValueChange={(value) => updateFilter('status', value)}
                      >
                        <SelectTrigger aria-label="Result">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All Results</SelectItem>
                          <SelectItem value="pass">Pass Only</SelectItem>
                          <SelectItem value="fail">Fail Only</SelectItem>
                        </SelectContent>
                      </Select>

                      {filterOptions.map(([key, label, all, options]) => (
                        <Select
                          key={key}
                          value={`id:${filters[key]}`}
                          onValueChange={(value) => updateFilter(key, value.slice(3))}
                        >
                          <SelectTrigger
                            className="min-w-0"
                            aria-label={label}
                            title={filters[key] || all}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="id:">{all}</SelectItem>
                            {options.map((id) => (
                              <SelectItem key={id} value={`id:${id}`}>
                                {id}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ))}
                    </div>
                  </CardContent>
                </Card>
              )}

              <Overview
                categoryStats={categoryStats}
                plugins={plugins}
                vulnerabilitiesDataGridRef={vulnerabilitiesDataGridRef}
              />
              <StrategyStats
                strategyStats={strategyStats}
                failuresByPlugin={failuresByPlugin}
                passesByPlugin={passesByPlugin}
                plugins={plugins}
              />
              <RiskCategories
                categoryStats={categoryStats}
                evalId={evalId}
                failuresByPlugin={failuresByPlugin}
                passesByPlugin={passesByPlugin}
              />
              <TestSuites
                evalId={evalId}
                categoryStats={categoryStats}
                plugins={plugins}
                failuresByPlugin={failuresByPlugin}
                passesByPlugin={passesByPlugin}
                vulnerabilitiesDataGridRef={vulnerabilitiesDataGridRef}
              />
              <FrameworkCompliance
                evalId={evalId}
                categoryStats={frameworkStats}
                config={evalData.config}
              />
            </>
          )}
        </div>
        <ToolsDialog
          open={isToolsDialogOpen}
          onClose={() => setIsToolsDialogOpen(false)}
          tools={tools}
        />
      </div>
      {embedded && (
        <ReportSettingsDialog
          embedded
          settings={reportSettings}
          open={reportSettingsOpen}
          onClose={() => setReportSettingsOpen(false)}
        />
      )}
    </>
  );
};
