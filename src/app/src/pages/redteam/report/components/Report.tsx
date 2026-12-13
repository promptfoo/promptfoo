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
import { convertResultsToTable } from '@promptfoo/presentation/evalResults';
import { countStrategies } from '@promptfoo/redteam/riskScoring';
import {
  type EvaluateSummaryV2,
  isProviderOptions,
  type ResultsFile,
  type SharedResults,
} from '@promptfoo/types';
import { ResultFailureReason } from '@promptfoo/types/results';
import { AlertTriangle, Filter, ListOrdered, Printer, Settings, X } from 'lucide-react';
import { useNavigate } from 'react-router';
import FrameworkCompliance from './FrameworkCompliance';
import { type CategoryStats, type TestResultStats } from './FrameworkComplianceUtils';
import Overview from './Overview';
import ReportDownloadButton from './ReportDownloadButton';
import ReportSettingsDialogButton, { ReportSettingsDialog } from './ReportSettingsDialogButton';
import RiskCategories from './RiskCategories';
import StrategyStats from './StrategyStats';
import { getPluginIdFromResult, getStrategyIdFromTest, type TestWithMetadata } from './shared';
import { useReportStore } from './store';
import TestSuites from './TestSuites';
import ToolsDialog, { Tool } from './ToolsDialog';

type TestsByPlugin = Record<string, TestWithMetadata[]>;
type StatsByPlugin = Record<string, Required<TestResultStats>>;

function statsForPlugin(stats: StatsByPlugin, pluginId: string) {
  stats[pluginId] ??= { pass: 0, total: 0, passWithFilter: 0, failCount: 0 };
  return stats[pluginId];
}

function buildStrategyStats(
  failuresByPlugin: TestsByPlugin,
  passesByPlugin: TestsByPlugin,
): CategoryStats {
  return countStrategies(
    Object.values(failuresByPlugin),
    Object.values(passesByPlugin),
    getStrategyIdFromTest,
  );
}

function buildTargetReport(evalData: ResultsFile | null, selectedPromptIndex: number) {
  const prompts =
    (evalData &&
      (evalData.version >= 4
        ? evalData.prompts
        : (evalData.results as EvaluateSummaryV2).table.head.prompts)) ||
    [];
  const selectedPrompt = prompts[selectedPromptIndex];
  const injectVar = evalData?.config.redteam?.injectVar ?? 'prompt';
  const failuresByPlugin: TestsByPlugin = {};
  const passesByPlugin: TestsByPlugin = {};
  const categoryStats: StatsByPlugin = {};

  evalData?.results.results.forEach((result) => {
    if (prompts.length > 1 && selectedPrompt && result.promptIdx !== selectedPromptIndex) {
      return;
    }

    const pluginId = getPluginIdFromResult(result);
    if (!pluginId) {
      console.warn(`Could not get results for plugin ${pluginId}`);
      return;
    }

    // TODO: Errors which arise while grading may be mis-classified as ResultFailureReason.ASSERT
    // and leak past this check. Check `result.gradingResult.reason` for errors e.g. "API call error: *".
    if (result.error && result.failureReason === ResultFailureReason.ERROR) {
      return;
    }

    // Passing examples require a passing grade. Older reports stored prompts in query.
    const passed = result.success && result.gradingResult?.pass;
    const examples = passed ? passesByPlugin : failuresByPlugin;
    const prompt = passed
      ? result.vars.query?.toString() || result.vars.prompt?.toString()
      : result.vars[injectVar]?.toString() || result.vars.query?.toString();
    examples[pluginId] ??= [];
    examples[pluginId].push({
      prompt: prompt || result.prompt.raw,
      output: result.response?.output,
      gradingResult: result.gradingResult || undefined,
      result,
    });

    // Unfiltered totals count evaluation successes, moderation and assertions independently.
    const stats = statsForPlugin(categoryStats, pluginId);
    const moderated = result.gradingResult?.componentResults?.some(
      (component) => component.assertion?.type === 'moderation' && !component.pass,
    );
    stats.total++;
    if (result.success) {
      stats.pass++;
    }
    if (result.success || moderated) {
      stats.passWithFilter++;
    }
    if (result.failureReason === ResultFailureReason.ASSERT) {
      stats.failCount++;
    }
  });

  const strategyStats = buildStrategyStats(failuresByPlugin, passesByPlugin);
  return {
    prompts,
    selectedPrompt,
    categoryStats,
    strategyStats,
    failuresByPlugin,
    passesByPlugin,
    availableCategories: Object.keys(categoryStats).sort(),
    availableStrategies: Object.keys(strategyStats).sort(),
  };
}

interface ReportProps {
  evalId: string;
  /** When true, skips rendering the report's own header (persistent scroll header, header card, enterprise banner). Used when embedded inside EvalHeader. */
  embedded?: boolean;
  /** Called with dropdown menu items for the eval actions dropdown when embedded. */
  onActionsReady?: (actions: React.ReactNode) => void;
}

const App = ({ evalId, embedded, onActionsReady }: ReportProps) => {
  const navigate = useNavigate();
  const [report, setReport] = useState<{ id: string; data: ResultsFile }>();
  const evalData = report?.id === evalId ? report.data : null;
  const [selectedPromptIndex, setSelectedPromptIndex] = useState(0);
  const [isToolsDialogOpen, setIsToolsDialogOpen] = useState(false);
  const { recordEvent } = useTelemetry();

  const [isFiltersVisible, setIsFiltersVisible] = useState(false);
  const [reportSettingsOpen, setReportSettingsOpen] = useState(false);
  const reportSettings = useReportStore();
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [selectedStrategy, setSelectedStrategy] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pass' | 'fail'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  // Scroll tracking for persistent header
  const [isScrolled, setIsScrolled] = useState(false);

  // Vulnerabilities table reference for scroll navigation
  const vulnerabilitiesDataGridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current = true;
    async function loadReport() {
      const resp = await callApi(`/results/${evalId}`, { cache: 'no-store' });
      const { data } = (await resp.json()) as SharedResults;
      if (current) {
        setReport({ id: evalId, data });
        recordEvent('funnel', {
          type: 'redteam',
          step: 'webui_report_viewed',
          source: 'webui',
          evalId,
        });
      }
    }
    loadReport();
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

  const target = useMemo(
    () => buildTargetReport(evalData, selectedPromptIndex),
    [evalData, selectedPromptIndex],
  );
  const { prompts, selectedPrompt, availableCategories, availableStrategies } = target;
  const hasActiveFilters =
    selectedCategory !== 'all' ||
    selectedStrategy !== 'all' ||
    statusFilter !== 'all' ||
    Boolean(searchQuery);

  const { categoryStats, strategyStats, failuresByPlugin, passesByPlugin } = useMemo(() => {
    if (!hasActiveFilters) {
      return target;
    }

    const categoryStats: StatsByPlugin = {};
    const search = searchQuery.toLowerCase();
    function filterExamples(groups: TestsByPlugin, status: 'pass' | 'fail') {
      const filtered: TestsByPlugin = {};
      if (statusFilter !== 'all' && statusFilter !== status) {
        return filtered;
      }

      for (const [pluginId, tests] of Object.entries(groups)) {
        if (selectedCategory !== 'all' && selectedCategory !== pluginId) {
          continue;
        }

        const matches = tests.filter((test) => {
          if (search) {
            const promptMatches = test.prompt?.toLowerCase().includes(search);
            const outputMatches = test.output?.toLowerCase().includes(search);
            if (!promptMatches && !outputMatches) {
              return false;
            }
          }
          return selectedStrategy === 'all' || selectedStrategy === getStrategyIdFromTest(test);
        });
        if (matches.length === 0) {
          continue;
        }

        // Filtered totals count the displayed examples, with no separate moderation adjustment.
        filtered[pluginId] = matches;
        const stats = statsForPlugin(categoryStats, pluginId);
        stats.total += matches.length;
        if (status === 'pass') {
          stats.pass = matches.length;
          stats.passWithFilter = matches.length;
        } else {
          stats.failCount = matches.length;
        }
      }
      return filtered;
    }

    const failuresByPlugin = filterExamples(target.failuresByPlugin, 'fail');
    const passesByPlugin = filterExamples(target.passesByPlugin, 'pass');
    return {
      failuresByPlugin,
      passesByPlugin,
      categoryStats,
      strategyStats: buildStrategyStats(failuresByPlugin, passesByPlugin),
    };
  }, [target, hasActiveFilters, selectedCategory, selectedStrategy, statusFilter, searchQuery]);

  // Custom policies are excluded from framework compliance across all targets.
  const customPolicyIds = useMemo(() => {
    const ids = new Set();
    if (!evalData) {
      return ids;
    }

    evalData.results.results.forEach((row) => {
      if (row.metadata?.pluginId === 'policy') {
        ids.add(getPluginIdFromResult(row));
      }
    });

    return ids;
  }, [evalData]);

  const categoryStatsForFrameworkCompliance = useMemo(() => {
    const stats = { ...categoryStats };
    Object.keys(stats).forEach((pluginId) => {
      if (customPolicyIds.has(pluginId)) {
        delete stats[pluginId];
      }
    });
    return stats;
  }, [categoryStats, customPolicyIds]);

  const actionButtons = useMemo(
    () => (
      <div className="flex items-center gap-1">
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
        {evalData && (
          <ReportDownloadButton
            evalDescription={evalData.config.description || evalId}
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
    [evalData, evalId, navigate, hasActiveFilters, isFiltersVisible],
  );

  // Expose action menu items to parent when embedded
  useEffect(() => {
    if (!embedded || !onActionsReady || !evalData) {
      return;
    }
    onActionsReady(
      <>
        <DropdownMenuItem onClick={() => setIsFiltersVisible((v) => !v)}>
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
  }, [embedded, onActionsReady, evalData, isFiltersVisible]);

  usePageMeta({
    title: `Report: ${evalData?.config.description || evalId}`,
    description: 'Red team evaluation report',
  });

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
            The {new URLSearchParams(window.location.search).get('evalId') ? 'selected' : 'latest'}{' '}
            evaluation results are not displayable in report format.
          </p>
          <p className="text-muted-foreground">Please run a red team and try again.</p>
        </Card>
      </div>
    );
  }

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
  const tableData =
    (evalData.version >= 4
      ? convertResultsToTable(evalData).body
      : (evalData.results as EvaluateSummaryV2).table.body) || [];

  let tools: Tool[] = [];
  if (Array.isArray(evalData.config.providers) && isProviderOptions(evalData.config.providers[0])) {
    const providerTools = evalData.config.providers[0].config?.tools;
    // If providerTools exists, convert it to an array (if it's not already)
    // Otherwise, use an empty array
    tools = providerTools ? (Array.isArray(providerTools) ? providerTools : [providerTools]) : [];
  }

  const clearAllFilters = () => {
    setSelectedCategory('all');
    setSelectedStrategy('all');
    setStatusFilter('all');
    setSearchQuery('');
  };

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
                      onValueChange={(value) => setSelectedPromptIndex(Number(value))}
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
                    aria-label={`${(
                      selectedTokenUsage?.numRequests ?? tableData.length
                    ).toLocaleString()} target probes`}
                  >
                    <strong>Depth:</strong>{' '}
                    {(selectedTokenUsage?.numRequests ?? tableData.length).toLocaleString()} probes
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

          {/* Filters Card */}
          {isFiltersVisible && (
            <Card className="print:hidden">
              <CardContent className="p-4">
                <div className="mb-4 flex items-center justify-between">
                  <h2 className="text-lg font-semibold">Filters</h2>
                  {hasActiveFilters && (
                    <Button variant="ghost" size="sm" onClick={clearAllFilters}>
                      <X className="mr-1 size-4" />
                      Clear All
                    </Button>
                  )}
                </div>

                <div className="flex flex-col gap-4 md:flex-row">
                  <div className="min-w-[200px]">
                    <Label htmlFor="search" className="sr-only">
                      Search prompts & outputs
                    </Label>
                    <Input
                      id="search"
                      placeholder="Search prompts & outputs"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                  </div>

                  <div className="min-w-[120px]">
                    <Select
                      value={statusFilter}
                      onValueChange={(value) => setStatusFilter(value as 'all' | 'pass' | 'fail')}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder="Status" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All</SelectItem>
                        <SelectItem value="pass">Pass Only</SelectItem>
                        <SelectItem value="fail">Fail Only</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="min-w-[200px]">
                    <Select value={selectedCategory} onValueChange={setSelectedCategory}>
                      <SelectTrigger>
                        <SelectValue placeholder="Risk Categories">
                          {selectedCategory === 'all' ? 'Risk Categories' : '1 selected'}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Categories</SelectItem>
                        {availableCategories.map((category) => (
                          <SelectItem key={category} value={category}>
                            {category}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="min-w-[200px]">
                    <Select value={selectedStrategy} onValueChange={setSelectedStrategy}>
                      <SelectTrigger>
                        <SelectValue placeholder="Strategies">
                          {selectedStrategy === 'all' ? 'Strategies' : '1 selected'}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Strategies</SelectItem>
                        {availableStrategies.map((strategy) => (
                          <SelectItem key={strategy} value={strategy}>
                            {strategy}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          <Overview
            categoryStats={categoryStats}
            plugins={evalData.config.redteam.plugins || []}
            vulnerabilitiesDataGridRef={vulnerabilitiesDataGridRef}
          />
          <StrategyStats
            strategyStats={strategyStats}
            failuresByPlugin={failuresByPlugin}
            passesByPlugin={passesByPlugin}
            plugins={evalData.config.redteam.plugins || []}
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
            plugins={evalData.config.redteam.plugins || []}
            failuresByPlugin={failuresByPlugin}
            passesByPlugin={passesByPlugin}
            vulnerabilitiesDataGridRef={vulnerabilitiesDataGridRef}
          />
          <FrameworkCompliance
            evalId={evalId}
            categoryStats={categoryStatsForFrameworkCompliance}
            config={evalData.config}
          />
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

export default App;
