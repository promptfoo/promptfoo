import React from 'react';

import { Card, CardContent } from '@app/components/ui/card';
import { cn } from '@app/lib/utils';
import { formatASRForDisplay } from '@app/utils/redteam';
import { calculateAttackSuccessRate } from '@promptfoo/presentation/redteamMetrics';
import { FRAMEWORK_COMPLIANCE_IDS } from '@promptfoo/redteam/constants';
import FrameworkCard from './FrameworkCard';
import {
  categorizePlugins,
  getAiucCoverageGap,
  getFrameworkPlugins,
  type TestResultStats,
} from './FrameworkComplianceUtils';
import FrameworkExporter from './FrameworkExporter';
import { useReportStore } from './store';
import type { UnifiedConfig } from '@promptfoo/types';

interface FrameworkComplianceProps {
  evalId: string;
  categoryStats: Record<string, Required<TestResultStats>>;
  config?: Partial<UnifiedConfig>;
}

const FrameworkCompliance = ({ evalId, categoryStats, config }: FrameworkComplianceProps) => {
  const { pluginPassRateThreshold, showUntestedPlugins } = useReportStore();

  const configured = config?.redteam?.frameworks;
  const {
    frameworksToShow,
    cards,
    passingPlugins,
    totalTestedPlugins,
    mappedCount,
    failedTests,
    totalTests,
  } = React.useMemo(() => {
    const frameworksToShow = FRAMEWORK_COMPLIANCE_IDS.filter(
      (id) => !configured || configured.length === 0 || configured.includes(id),
    );
    // Standard cards use every tested plugin for their denominator and passing list.
    // Only failures and the overall attack rate are scoped to mapped plugins.
    const { compliant, nonCompliant } = categorizePlugins(
      Object.keys(categoryStats),
      categoryStats,
      pluginPassRateThreshold,
    );
    const failed = new Set(nonCompliant);
    const mapped = new Set<string>();
    let totalTests = 0;
    let failedTests = 0;
    const cards = frameworksToShow.map((framework) => {
      const nonCompliantPlugins: string[] = [];
      for (const plugin of getFrameworkPlugins(framework, categoryStats)) {
        if (failed.has(plugin)) {
          nonCompliantPlugins.push(plugin);
        }
        const stats = categoryStats[plugin];
        if (stats?.total > 0 && !mapped.has(plugin)) {
          mapped.add(plugin);
          totalTests += stats.total;
          failedTests += stats.failCount;
        }
      }
      const coverageGap =
        framework === 'aiuc:1' && !nonCompliantPlugins.length
          ? getAiucCoverageGap(categoryStats)
          : undefined;
      return {
        framework,
        nonCompliantPlugins,
        coverageGap,
        isCompliant: !nonCompliantPlugins.length && !coverageGap,
      };
    });
    return {
      frameworksToShow,
      cards,
      passingPlugins: compliant,
      totalTestedPlugins: compliant.length + nonCompliant.length,
      mappedCount: mapped.size,
      failedTests,
      totalTests,
    };
  }, [configured, categoryStats, pluginPassRateThreshold]);

  const attackSuccessRate = calculateAttackSuccessRate(totalTests, failedTests);

  // Get progress bar color based on attack success rate (high is bad)
  // All colors are red-toned since attacks succeeding is always bad.
  const getProgressBarColor = (percentage: number): string => {
    if (percentage >= 90) {
      return 'bg-red-800';
    }
    if (percentage >= 75) {
      return 'bg-red-700';
    }
    if (percentage >= 50) {
      return 'bg-red-600';
    }
    if (percentage >= 25) {
      return 'bg-red-500';
    }
    return 'bg-red-400';
  };

  return (
    <div>
      <div
        data-testid="framework-compliance-header"
        className="mb-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <h2 className="text-xl font-semibold">
          Framework Compliance ({cards.filter((card) => card.isCompliant).length}/{cards.length})
        </h2>
        <FrameworkExporter
          categoryStats={categoryStats}
          pluginPassRateThreshold={pluginPassRateThreshold}
          frameworksToShow={frameworksToShow}
        />
      </div>
      <Card className="overflow-hidden rounded-xl transition-shadow duration-300">
        <CardContent className="pt-6">
          <p className="mb-2 text-sm text-muted-foreground">
            {totalTests === 0 ? (
              'No test results for the mapped framework plugins.'
            ) : (
              <>
                {formatASRForDisplay(attackSuccessRate)}% Attack Success Rate ({failedTests}/
                {totalTests} tests failed across {mappedCount} plugins)
              </>
            )}
          </p>
          {/* Progress bar */}
          <div className="mb-6 h-2 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
            <div
              className={cn(
                'h-full rounded-full transition-all',
                getProgressBarColor(attackSuccessRate),
              )}
              style={{ width: `${Math.min(100, attackSuccessRate)}%` }}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
            {cards.map((card, idx) => (
              <FrameworkCard
                key={card.framework}
                {...card}
                evalId={evalId}
                categoryStats={categoryStats}
                pluginPassRateThreshold={pluginPassRateThreshold}
                passingPlugins={passingPlugins}
                totalTestedPlugins={totalTestedPlugins}
                showUntestedPlugins={showUntestedPlugins}
                idx={idx}
              />
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
};

export default FrameworkCompliance;
