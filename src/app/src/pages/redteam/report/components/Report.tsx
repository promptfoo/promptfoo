import { useEffect, useMemo, useRef, useState } from 'react';

import EnterpriseBanner from '@app/components/EnterpriseBanner';
import { Badge } from '@app/components/ui/badge';
import { Button } from '@app/components/ui/button';
import { Card, CardContent } from '@app/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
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
import {
  type EvaluateResult,
  type EvaluateSummaryV2,
  isProviderOptions,
  type ResultLightweightWithLabel,
  type ResultsFile,
  type SharedResults,
} from '@promptfoo/types';
import { ResultFailureReason } from '@promptfoo/types/results';
import { getRedteamInterruption } from '@promptfoo/util/providerResponse';
import { AlertTriangle, Filter, ListOrdered, Printer, Settings, X } from 'lucide-react';
import { useNavigate } from 'react-router';
import CoverageAlert from './CoverageAlert';
import FrameworkCompliance from './FrameworkCompliance';
import { type CategoryStats, type TestResultStats } from './FrameworkComplianceUtils';
import Overview from './Overview';
import ReportDownloadButton from './ReportDownloadButton';
import ReportSettingsDialogButton from './ReportSettingsDialogButton';
import RiskCategories from './RiskCategories';
import StrategyStats from './StrategyStats';
import { getPluginIdFromResult, getStrategyIdFromTest, type TestWithMetadata } from './shared';
import { useReportStore } from './store';
import TestSuites from './TestSuites';
import ToolsDialog, { Tool } from './ToolsDialog';

const defaultFilters = { category: 'all', strategy: 'all', status: 'all', search: '' };

interface ReportTest extends TestWithMetadata {
  category: string;
  strategy: string;
  result: EvaluateResult;
}

function reportTests(data: ResultsFile | null, target: number) {
  const gradedPlugins = new Set<string>();
  const errors = new Map<string, number>();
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

  // Coverage and filter choices describe the selected target, regardless of active filters.
  for (const row of data?.results.results ?? []) {
    if (prompts.length > 1 && row.promptIdx !== target) {
      continue;
    }
    probes++;
    const category = getPluginIdFromResult(row);
    const plugin =
      row.metadata?.pluginId || row.testCase?.metadata?.pluginId || category || 'unknown';
    if (row.failureReason === ResultFailureReason.ERROR) {
      errors.set(plugin, (errors.get(plugin) ?? 0) + 1);
      continue;
    }
    gradedPlugins.add(plugin);
    if (!category) {
      continue;
    }
    const example = {
      prompt: row.vars[injectVar]?.toString() || row.vars.query?.toString() || row.prompt.raw,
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
    recovery: data && getRedteamInterruption(prompts, data.results.results),
    gradedPlugins,
    errors,
    categories: [...categories].sort(),
    strategies: [...strategies].sort(),
  };
}

function summarizeReport(tests: ReportTest[], filters: typeof defaultFilters) {
  const categoryStats: Record<string, Required<TestResultStats>> = Object.create(null);
  const strategyStats: CategoryStats = Object.create(null);
  const frameworkStats: typeof categoryStats = Object.create(null);
  const failuresByPlugin: Record<string, TestWithMetadata[]> = Object.create(null);
  const passesByPlugin: Record<string, TestWithMetadata[]> = Object.create(null);
  const search = filters.search.toLowerCase();

  const matches = (value: unknown) =>
    String(value ?? '')
      .toLowerCase()
      .includes(search);

  for (const example of tests) {
    const { category, strategy, result: row } = example;
    if (
      (filters.category !== 'all' && filters.category !== category) ||
      (filters.strategy !== 'all' && filters.strategy !== strategy) ||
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
    const method = (strategyStats[strategy] ??= { pass: 0, total: 0, failCount: 0 });
    for (const counts of [stats, method]) {
      counts.total++;
      counts[row.success ? 'pass' : 'failCount']++;
    }
    if (
      row.success ||
      row.gradingResult?.componentResults?.some(
        (result) => result.assertion?.type === 'moderation' && !result.pass,
      )
    ) {
      stats.passWithFilter++;
    }
    // Custom policies have individual category IDs and do not belong to any framework.
    if (row.metadata?.pluginId !== 'policy') {
      frameworkStats[category] = stats;
    }
  }
  return { categoryStats, strategyStats, frameworkStats, failuresByPlugin, passesByPlugin };
}

interface ReportProps {
  /** When provided, uses this evalId instead of reading from URL search params. */
  evalId?: string;
  /** When true, skips rendering the report's own header (persistent scroll header, header card, enterprise banner). Used when embedded inside EvalHeader. */
  embedded?: boolean;
  /** Called with dropdown menu items for the eval actions dropdown when embedded. */
  onActionsReady?: (actions: React.ReactNode) => void;
}

const App = ({ evalId: evalIdProp, embedded, onActionsReady }: ReportProps = {}) => {
  const navigate = useNavigate();
  const [{ evalId, evalData }, setReport] = useState<{
    evalId: string | null;
    evalData: ResultsFile | null;
  }>({ evalId: null, evalData: null });
  const [selectedPromptIndex, setSelectedPromptIndex] = useState(0);
  const [isToolsDialogOpen, setIsToolsDialogOpen] = useState(false);
  const { recordEvent } = useTelemetry();

  const [isFiltersVisible, setIsFiltersVisible] = useState(false);
  const [reportSettingsOpen, setReportSettingsOpen] = useState(false);
  const { pluginPassRateThreshold, setPluginPassRateThreshold } = useReportStore();
  const [filters, setFilters] = useState(defaultFilters);
  const hasActiveFilters =
    filters.category !== 'all' ||
    filters.strategy !== 'all' ||
    filters.status !== 'all' ||
    Boolean(filters.search);
  function updateFilter(key: keyof typeof filters, value: string) {
    setFilters((current) => ({ ...current, [key]: value }));
  }
  // Scroll tracking for persistent header
  const [isScrolled, setIsScrolled] = useState(false);

  // Vulnerabilities table reference for scroll navigation
  const vulnerabilitiesDataGridRef = useRef<HTMLDivElement>(null);

  const requestedId = evalIdProp || new URLSearchParams(window.location.search).get('evalId');
  useEffect(() => {
    let stale = false;
    async function loadReport() {
      let id = requestedId;
      if (!id) {
        const recent = await callApi('/results', { cache: 'no-store' });
        if (!recent.ok || stale) {
          return;
        }
        const { data } = (await recent.json()) as { data: ResultLightweightWithLabel[] };
        id = data?.[0]?.evalId;
        if (!id) {
          return;
        }
      }
      const resp = await callApi(`/results/${id}`, { cache: 'no-store' });
      const body = (await resp.json()) as SharedResults;
      if (stale) {
        return;
      }
      // Keep the retry command and the visible results on the same evaluation.
      setReport({ evalId: id, evalData: body.data });
      setSelectedPromptIndex(0);
      setFilters(defaultFilters);
      recordEvent('funnel', {
        type: 'redteam',
        step: 'webui_report_viewed',
        source: 'webui',
        evalId: id,
      });
    }
    loadReport().catch((error) => console.error('Failed to fetch report', error));
    return () => {
      stale = true;
    };
  }, [requestedId, recordEvent]);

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

  const { tests, probes, prompts, recovery, gradedPlugins, errors, categories, strategies } =
    useMemo(() => reportTests(evalData, selectedPromptIndex), [evalData, selectedPromptIndex]);
  const hasResults = gradedPlugins.size > 0;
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
  }, [embedded, onActionsReady, evalData, evalId, isFiltersVisible, hasResults]);

  usePageMeta({
    title: `Report: ${evalData?.config.description || evalId || 'Red Team'}`,
    description: 'Red team evaluation report',
  });

  if (!evalData || !evalId) {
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
            The {requestedId ? 'selected' : 'latest'} evaluation results are not displayable in
            report format.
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
                  {selectedPrompt && prompts.length > 1 ? (
                    <Select
                      value={String(selectedPromptIndex)}
                      onValueChange={(value) => {
                        setSelectedPromptIndex(Number(value));
                        setFilters(defaultFilters);
                      }}
                    >
                      <SelectTrigger className="h-6 w-auto rounded-full border-none bg-muted px-3 text-xs">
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
                  ) : null}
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

          <CoverageAlert
            recovery={recovery}
            evalId={evalId}
            remote={evalData.config.metadata?.redteamRemote === true}
            gradedPlugins={gradedPlugins}
            errors={errors}
            generation={evalData.config.metadata?.generation}
          />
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
                          value={filters[key]}
                          onValueChange={(value) => updateFilter(key, value)}
                        >
                          <SelectTrigger
                            className="min-w-0"
                            aria-label={label}
                            title={filters[key] === 'all' ? all : filters[key]}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="all">{all}</SelectItem>
                            {options.map((id) => (
                              <SelectItem key={id} value={id}>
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
        <Dialog
          open={reportSettingsOpen}
          onOpenChange={(isOpen) => !isOpen && setReportSettingsOpen(false)}
        >
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Report Settings</DialogTitle>
            </DialogHeader>
            <div className="space-y-6 py-4">
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <Label htmlFor="plugin-pass-rate-embedded">Plugin Pass Rate Threshold</Label>
                  <span className="text-sm font-medium text-muted-foreground">
                    {Number.isNaN(pluginPassRateThreshold)
                      ? 'NaN'
                      : `${(Math.min(1, Math.max(0, pluginPassRateThreshold || 0)) * 100).toFixed(0)}%`}
                  </span>
                </div>
                <p className="text-sm text-muted-foreground">
                  Sets the threshold for considering a plugin as passed on the risk cards.
                </p>
                <input
                  id="plugin-pass-rate-embedded"
                  type="range"
                  value={
                    Number.isNaN(pluginPassRateThreshold)
                      ? 0
                      : Math.min(1, Math.max(0, pluginPassRateThreshold || 0))
                  }
                  onChange={(e) => setPluginPassRateThreshold(Number.parseFloat(e.target.value))}
                  min={0}
                  max={1}
                  step={0.05}
                  className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-primary"
                />
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>0%</span>
                  <span>50%</span>
                  <span>100%</span>
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button onClick={() => setReportSettingsOpen(false)}>Close</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
};

export default App;
