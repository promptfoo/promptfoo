import { Badge } from '@app/components/ui/badge';
import { Card, CardContent } from '@app/components/ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { cn } from '@app/lib/utils';
import { calculateAttackSuccessRate } from '@promptfoo/presentation/redteamMetrics';
import {
  ALIASED_PLUGIN_MAPPINGS,
  FRAMEWORK_NAMES,
  riskCategorySeverityMap,
  Severity,
  severityDisplayNames,
} from '@promptfoo/redteam/constants';
import { CheckCircle, Info } from 'lucide-react';
import { compareByASRDescending } from '../utils/utils';
import {
  type CategoryStats,
  categorizePlugins,
  expandPluginCollections,
  FRAMEWORK_DESCRIPTIONS,
  type getAiucCoverageGap,
  getCategoryLabel,
  hasNamedCategories,
} from './FrameworkComplianceUtils';
import FrameworkPluginResult from './FrameworkPluginResult';

// Maps severity to badge variants and styling
const severityBadgeVariants: Record<
  Severity,
  { variant: 'critical' | 'high' | 'medium' | 'low' | 'info'; tooltip: string }
> = {
  [Severity.Critical]: {
    variant: 'critical',
    tooltip: 'Critical: Requires immediate attention - high risk security vulnerabilities',
  },
  [Severity.High]: {
    variant: 'high',
    tooltip: 'High: Serious security issues that should be prioritized',
  },
  [Severity.Medium]: {
    variant: 'medium',
    tooltip: 'Medium: Moderate security concerns that should be addressed',
  },
  [Severity.Low]: {
    variant: 'low',
    tooltip: 'Low: Minor issues with limited security impact',
  },
  [Severity.Informational]: {
    variant: 'info',
    tooltip: 'Informational: Findings for awareness with no direct security impact',
  },
};

type PluginResultType = 'failed' | 'passed' | 'untested';

const severitySortOrder: Record<Severity, number> = {
  [Severity.Critical]: 0,
  [Severity.High]: 1,
  [Severity.Medium]: 2,
  [Severity.Low]: 3,
  [Severity.Informational]: 4,
};

const getPluginSeverity = (plugin: string): Severity => {
  return riskCategorySeverityMap[plugin as keyof typeof riskCategorySeverityMap] || Severity.Low;
};

function getFrameworkSeverity(failed: string[]): Severity {
  // Informational failures still get at least a Low framework badge.
  return failed.reduce<Severity>((highest, plugin) => {
    const severity = getPluginSeverity(plugin);
    return severitySortOrder[severity] < severitySortOrder[highest] ? severity : highest;
  }, Severity.Low);
}

type CategoryBadgeVariant = 'success' | 'secondary' | 'destructive';

const getCategoryBadgeData = (
  testedCount: number,
  nonCompliantCount: number,
  visibleUntestedCount: number,
): { variant: CategoryBadgeVariant; label: string } => {
  if (testedCount === 0 && visibleUntestedCount === 0) {
    return {
      variant: 'secondary',
      label: 'Not tested',
    };
  }

  if (testedCount > 0) {
    return {
      variant: nonCompliantCount === 0 ? 'success' : 'destructive',
      label: `${nonCompliantCount} / ${testedCount} plugins failed`,
    };
  }

  return {
    variant: 'secondary',
    label: `${visibleUntestedCount} Untested`,
  };
};

function FrameworkPluginResults({
  categoryStats,
  evalId,
  showUntestedHeading,
  failed,
  passed,
  untested,
}: {
  categoryStats: CategoryStats;
  evalId: string;
  showUntestedHeading?: boolean;
  failed: string[];
  passed: string[];
  untested: string[];
}) {
  const getPluginASR = (plugin: string) => {
    const stats = categoryStats[plugin];
    return {
      asr: stats ? calculateAttackSuccessRate(stats.total, stats.failCount) : 0,
      total: stats ? stats.total : 0,
      failCount: stats ? stats.failCount : 0,
    };
  };
  const renderPlugins = (plugins: string[], type: PluginResultType) => {
    const sorted = [...plugins].sort((a, b) =>
      type === 'untested'
        ? severitySortOrder[getPluginSeverity(a)] - severitySortOrder[getPluginSeverity(b)]
        : compareByASRDescending(getPluginASR(a), getPluginASR(b)),
    );
    return sorted.map((plugin, index) => (
      <FrameworkPluginResult
        key={`${plugin}-${index}`}
        evalId={evalId}
        plugin={plugin}
        getPluginASR={getPluginASR}
        type={type}
      />
    ));
  };

  return (
    <div>
      {failed.length > 0 && (
        <div className="bg-red-50/50 px-2 py-1 dark:bg-red-950/20">
          <span className="text-xs font-bold text-destructive">Failed:</span>
        </div>
      )}
      {renderPlugins(failed, 'failed')}
      {passed.length > 0 && (
        <div className="mt-2 bg-emerald-50/50 px-2 py-1 dark:bg-emerald-950/20">
          <span className="text-xs font-bold text-emerald-600 dark:text-emerald-500">Passed:</span>
        </div>
      )}
      {renderPlugins(passed, 'passed')}
      {showUntestedHeading && untested.length > 0 && (
        <div className="mt-2 bg-gray-100/50 px-2 py-1 dark:bg-gray-800/20">
          <span className="text-xs font-bold text-muted-foreground">Not Tested:</span>
        </div>
      )}
      {renderPlugins(untested, 'untested')}
    </div>
  );
}

interface FrameworkCardProps {
  evalId: string;
  framework: string;
  isCompliant: boolean;
  coverageGap?: ReturnType<typeof getAiucCoverageGap>;
  passingPlugins: string[];
  totalTestedPlugins: number;
  categoryStats: CategoryStats;
  pluginPassRateThreshold: number;
  nonCompliantPlugins: string[];
  showUntestedPlugins: boolean;
  idx: number;
}

const FrameworkCard = ({
  evalId,
  framework,
  isCompliant,
  coverageGap,
  passingPlugins,
  totalTestedPlugins,
  categoryStats,
  pluginPassRateThreshold,
  nonCompliantPlugins,
  showUntestedPlugins,
  idx,
}: FrameworkCardProps) => {
  const frameworkSeverity = getFrameworkSeverity(nonCompliantPlugins);
  const categories = Object.entries(ALIASED_PLUGIN_MAPPINGS[framework] ?? {});
  const named = hasNamedCategories(framework) && categories.length > 0;
  // A standard card shows untested plugins once per control, including overlaps.
  const untested =
    showUntestedPlugins && !named
      ? categories
          .flatMap(([, { plugins }]) => [...expandPluginCollections(plugins, categoryStats)])
          .filter((plugin) => !categoryStats[plugin] || categoryStats[plugin].total === 0)
      : [];

  return (
    <Card
      className={cn(
        'framework-item',
        !coverageGap && (isCompliant ? 'compliant' : 'non-compliant'),
        !coverageGap &&
          (isCompliant
            ? 'bg-emerald-50/50 dark:bg-emerald-950/20'
            : 'bg-red-50/50 dark:bg-red-950/20'),
        idx !== 0 && 'break-inside-avoid print:break-inside-avoid',
      )}
    >
      <CardContent className="pt-6">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-semibold">{FRAMEWORK_NAMES[framework]}</h3>
            <Tooltip>
              <TooltipTrigger asChild>
                <Info className="size-4 text-muted-foreground opacity-70" />
              </TooltipTrigger>
              <TooltipContent>{FRAMEWORK_DESCRIPTIONS[framework] || ''}</TooltipContent>
            </Tooltip>
          </div>
          <div className="flex items-center">
            {coverageGap ? (
              <Badge variant="secondary">{coverageGap}</Badge>
            ) : isCompliant ? (
              <CheckCircle className="icon-compliant size-5 text-emerald-600 dark:text-emerald-500" />
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span aria-label={severityBadgeVariants[frameworkSeverity].tooltip}>
                    <Badge
                      variant={severityBadgeVariants[frameworkSeverity].variant}
                      className="font-bold"
                    >
                      {severityDisplayNames[frameworkSeverity]}
                    </Badge>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{severityBadgeVariants[frameworkSeverity].tooltip}</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
        {/* Always expanded */}
        <div className="mt-4">
          {named ? (
            // Show categorized plugins for frameworks with named categories
            <div className="space-y-4">
              {categories.map(([categoryId, { plugins: categoryPlugins, untestedBehavior }]) => {
                const expandedPlugins = expandPluginCollections(categoryPlugins, categoryStats);
                const {
                  compliant: compliantCategoryPlugins,
                  nonCompliant: nonCompliantCategoryPlugins,
                  untested: untestedPlugins,
                } = categorizePlugins(expandedPlugins, categoryStats, pluginPassRateThreshold);

                const visibleUntestedItems = showUntestedPlugins ? untestedPlugins : [];
                const testedCount =
                  compliantCategoryPlugins.length + nonCompliantCategoryPlugins.length;
                const showHeaderBorder = testedCount > 0 && nonCompliantCategoryPlugins.length > 0;
                const partial =
                  framework === 'aiuc:1' &&
                  testedCount > 0 &&
                  !nonCompliantCategoryPlugins.length &&
                  (untestedPlugins.length > 0 || untestedBehavior);
                const categoryBadge = partial
                  ? {
                      variant: 'secondary' as const,
                      label: untestedPlugins.length
                        ? `${testedCount} / ${expandedPlugins.size} plugins tested`
                        : 'Partial coverage',
                    }
                  : getCategoryBadgeData(
                      testedCount,
                      nonCompliantCategoryPlugins.length,
                      visibleUntestedItems.length,
                    );

                return (
                  <div key={categoryId} className="overflow-hidden rounded border border-border">
                    <div
                      className={cn(
                        'flex flex-col items-start gap-2 bg-black/5 p-2 dark:bg-white/5 sm:flex-row sm:items-center sm:justify-between',
                        showHeaderBorder && 'border-b border-border',
                      )}
                    >
                      <span className="text-sm font-medium">
                        {getCategoryLabel(framework, categoryId)}
                      </span>
                      <Badge
                        variant={categoryBadge.variant}
                        className="h-5 whitespace-nowrap text-[0.7rem]"
                      >
                        {categoryPlugins.length === 0 ? 'No built-in tests' : categoryBadge.label}
                      </Badge>
                    </div>

                    {untestedBehavior && (
                      <p className="px-2 py-1 text-xs text-muted-foreground">
                        {untestedBehavior} not tested
                      </p>
                    )}
                    <FrameworkPluginResults
                      categoryStats={categoryStats}
                      evalId={evalId}
                      showUntestedHeading
                      failed={nonCompliantCategoryPlugins}
                      passed={compliantCategoryPlugins}
                      untested={visibleUntestedItems}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            // Standard list view for other frameworks but with same format
            <div className="overflow-hidden rounded border border-border">
              <div className="flex items-center justify-between border-b border-border bg-black/5 p-2 dark:bg-white/5">
                <span className="text-sm font-medium">Framework Results</span>
                <Badge
                  variant={nonCompliantPlugins.length === 0 ? 'success' : 'destructive'}
                  className="h-5 whitespace-nowrap text-[0.7rem]"
                >
                  {nonCompliantPlugins.length} / {totalTestedPlugins} failed
                </Badge>
              </div>
              <FrameworkPluginResults
                categoryStats={categoryStats}
                evalId={evalId}
                failed={nonCompliantPlugins}
                passed={passingPlugins}
                untested={untested}
              />
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
};

export default FrameworkCard;
