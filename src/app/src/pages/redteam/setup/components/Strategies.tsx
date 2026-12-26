import { useEffect, useState } from 'react';

import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@app/components/ui/collapsible';
import { useApiHealth } from '@app/hooks/useApiHealth';
import { useTelemetry } from '@app/hooks/useTelemetry';
import { useToast } from '@app/hooks/useToast';
import {
  AGENTIC_STRATEGIES_SET,
  ALL_STRATEGIES,
  MULTI_MODAL_STRATEGIES_SET,
  MULTI_TURN_STRATEGIES,
  MULTI_TURN_STRATEGY_SET,
  STRATEGIES_REQUIRING_REMOTE_SET,
  strategyDescriptions,
  strategyDisplayNames,
} from '@promptfoo/redteam/constants';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import { Link as RouterLink } from 'react-router';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import EstimationsDisplay from './EstimationsDisplay';
import PageWrapper from './PageWrapper';
import StrategyConfigDialog from './StrategyConfigDialog';
import { AgenticStrategiesGroup } from './strategies/AgenticStrategiesGroup';
import { HERO_STRATEGIES, HeroStrategiesSection } from './strategies/HeroStrategiesSection';
import { StrategySection } from './strategies/StrategySection';
import { SystemConfiguration } from './strategies/SystemConfiguration';
import {
  getStrategyId,
  isStrategyConfigured,
  STRATEGIES_REQUIRING_CONFIG,
} from './strategies/utils';
import { TestCaseGenerationProvider } from './TestCaseGenerationProvider';
import type { RedteamStrategy, StrategyConfig } from '@promptfoo/redteam/types';

import type { StrategyCardData, StrategySelectionProps } from './strategies/types';

interface StrategiesProps {
  onNext: () => void;
  onBack: () => void;
}

// Basic is counted for the performance warning but has no card or section reset.
const availableStrategies: StrategyCardData[] = ALL_STRATEGIES.filter(
  (id) => id !== 'default' && id !== 'multilingual',
).map((id) => ({
  id,
  name: strategyDisplayNames[id] || id,
  description:
    id === 'layer'
      ? 'Applies multiple transformation strategies sequentially, where each step modifies test cases before passing to the next step.'
      : strategyDescriptions[id],
}));
const advancedStrategies = availableStrategies.filter(
  ({ id }) => id !== 'basic' && !HERO_STRATEGIES.some((hero) => hero.id === id),
);
const advancedIds = new Set<string>(advancedStrategies.map((s) => s.id));
const agentic = advancedStrategies.filter((s) => AGENTIC_STRATEGIES_SET.has(s.id));
const singleTurnStrategies = agentic.filter((s) => !MULTI_TURN_STRATEGY_SET.has(s.id));
const multiTurnStrategies = MULTI_TURN_STRATEGIES.map((id) =>
  agentic.find((s) => s.id === id),
).filter((s) => s !== undefined);
const multiModal = advancedStrategies.filter((s) => MULTI_MODAL_STRATEGIES_SET.has(s.id));
const other = advancedStrategies.filter(
  (s) => !AGENTIC_STRATEGIES_SET.has(s.id) && !MULTI_MODAL_STRATEGIES_SET.has(s.id),
);

function isStrategyAuthGated(id: string) {
  return id === 'gcg';
}

function withConfig(strategy: RedteamStrategy, patch: Partial<StrategyConfig>) {
  return {
    id: getStrategyId(strategy),
    config: { ...(typeof strategy === 'object' ? strategy.config : {}), ...patch },
  };
}

export default function Strategies({ onNext, onBack }: StrategiesProps) {
  const { config, updateConfig } = useRedTeamConfig();
  const { recordEvent } = useTelemetry();
  const toast = useToast();
  const {
    data: { status: apiHealthStatus },
  } = useApiHealth();
  const isStatefulValue = config.target?.config?.stateful === true;

  const [editingId, setEditingId] = useState<string | null>(null);
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);

  useEffect(() => {
    recordEvent('webui_page_view', { page: 'redteam_config_strategies' });
  }, [recordEvent]);

  const isRemoteGenerationDisabled = apiHealthStatus === 'disabled';
  function isStrategyDisabled(id: string) {
    return (
      isStrategyAuthGated(id) ||
      (isRemoteGenerationDisabled && STRATEGIES_REQUIRING_REMOTE_SET.has(id))
    );
  }

  const selectedIds = config.strategies
    .filter((s) => typeof s === 'string' || s.id !== 'basic' || s.config?.enabled !== false)
    .map(getStrategyId);
  const selectedAdvancedCount = selectedIds.filter((id) => advancedIds.has(id)).length;
  const showSystemConfig = selectedIds.includes('goat') || selectedIds.includes('crescendo');

  // Imported strategies can repeat. Cards display the first match, but every entry must be valid.
  const findStrategy = (id: string | null) =>
    config.strategies.find((s) => getStrategyId(s) === id);
  const editing = findStrategy(editingId);
  const unconfigured = config.strategies.filter((s) => !isStrategyConfigured(s)).map(getStrategyId);
  const warningMessage = unconfigured.length
    ? `Please configure the following ${unconfigured.length === 1 ? 'strategy' : 'strategies'}: ${unconfigured.join(', ')}`
    : '';

  function deselectStrategies(ids: string[]) {
    updateConfig(
      'strategies',
      config.strategies.filter((s) => !ids.includes(getStrategyId(s))),
    );
  }

  function handleStrategyToggle(id: string) {
    if (selectedIds.includes(id)) {
      deselectStrategies([id]);
      return;
    }
    if (isStrategyDisabled(id)) {
      toast.showToast(
        isStrategyAuthGated(id)
          ? 'This strategy is available in Promptfoo Enterprise.'
          : 'This strategy requires remote generation to be enabled. Unset PROMPTFOO_DISABLE_REMOTE_GENERATION or PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION.',
        'error',
      );
      return;
    }

    recordEvent('feature_used', { feature: 'redteam_config_strategy_selected', strategy: id });
    updateConfig('strategies', [
      ...config.strategies,
      { id, config: MULTI_TURN_STRATEGY_SET.has(id) ? { stateful: isStatefulValue } : {} },
    ]);
    if (STRATEGIES_REQUIRING_CONFIG.includes(id)) {
      setEditingId(id);
    }
  }

  function handleStatefulChange(stateful: boolean) {
    updateConfig('target', {
      ...config.target,
      config: { ...config.target.config, stateful },
    });
    updateConfig(
      'strategies',
      config.strategies.map((s) =>
        MULTI_TURN_STRATEGY_SET.has(getStrategyId(s)) ? withConfig(s, { stateful }) : s,
      ),
    );
  }

  function updateStrategyConfig(id: string, next: Partial<StrategyConfig>) {
    updateConfig(
      'strategies',
      config.strategies.map((s) => {
        if (s === editing) {
          return { id, config: next };
        }
        if (getStrategyId(s) !== id || isStrategyConfigured(s)) {
          return s;
        }
        return withConfig(
          s,
          id === 'layer' ? { steps: next.steps } : { strategyText: next.strategyText },
        );
      }),
    );
  }

  const selection: StrategySelectionProps = {
    selectedIds,
    onToggle: handleStrategyToggle,
    onConfigClick: setEditingId,
    isStrategyDisabled,
    isRemoteGenerationDisabled,
    isStrategyAuthGated,
    isStrategyConfigured: (id) => {
      const strategy = findStrategy(id);
      return strategy === undefined || isStrategyConfigured(strategy);
    },
  };

  return (
    <PageWrapper
      title="Strategies"
      description={
        <div className="max-w-[1200px]">
          <p className="mb-4">
            Strategies are attack techniques that systematically probe LLM applications for
            vulnerabilities. While plugins generate adversarial inputs, strategies determine how
            these inputs are delivered to maximize attack success rates.{' '}
            <RouterLink
              className="underline"
              to="https://www.promptfoo.dev/docs/red-team/strategies/"
              target="_blank"
            >
              Learn More
            </RouterLink>
          </p>
          <p>Choose the red team strategies to guide how attacks are generated and executed.</p>
        </div>
      }
      onNext={onNext}
      onBack={onBack}
      warningMessage={warningMessage}
    >
      {/* Warning banner when remote generation is disabled - full width sticky */}
      {isRemoteGenerationDisabled && (
        <Alert variant="warning" className="sticky top-0 z-10 -mx-3 mb-3 rounded-none shadow-sm">
          <AlertTriangle className="size-4" />
          <AlertContent>
            <AlertTitle>Remote Generation Disabled</AlertTitle>
            <AlertDescription>
              Some strategies require remote generation and are currently unavailable. These
              strategies include GOAT, GCG, audio, video, and other advanced attack techniques. To
              enable them, unset the <code>PROMPTFOO_DISABLE_REMOTE_GENERATION</code> or{' '}
              <code>PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION</code> environment variables.
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {/* Warning banner when all/most strategies are selected - full width sticky */}
      {selectedIds.length >= availableStrategies.length * 0.8 && (
        <Alert variant="warning" className="sticky top-0 z-[9] -mx-3 mb-3 rounded-none shadow-sm">
          <AlertTriangle className="size-4" />
          <AlertContent>
            <AlertTitle>Performance Warning: Too Many Strategies Selected</AlertTitle>
            <AlertDescription>
              Selecting many strategies is usually not efficient and will significantly increase
              evaluation time and cost. It's recommended to use the preset configurations or select
              only the strategies specifically needed for your use case.
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      <TestCaseGenerationProvider redTeamConfig={config} allowPluginChange>
        <div>
          <EstimationsDisplay config={config} />

          {/* Hero Section - Recommended Strategies (Meta + Hydra) */}
          <HeroStrategiesSection {...selection} />

          {/* Advanced Strategies - Collapsed by default */}
          <Collapsible open={isAdvancedOpen} onOpenChange={setIsAdvancedOpen}>
            <CollapsibleTrigger className="mb-4 flex w-full cursor-pointer items-center gap-2 rounded-lg border border-border bg-muted/30 px-4 py-3 text-left transition-colors hover:bg-muted/50">
              <ChevronRight
                className={`size-4 text-muted-foreground transition-transform duration-200 ${
                  isAdvancedOpen ? 'rotate-90' : ''
                }`}
              />
              <span className="font-medium">Show Advanced Strategies</span>
              <span className="text-sm text-muted-foreground">
                ({selectedAdvancedCount} selected)
              </span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              {/* Agentic strategies grouped */}
              {(singleTurnStrategies.length > 0 || multiTurnStrategies.length > 0) && (
                <AgenticStrategiesGroup
                  singleTurnStrategies={singleTurnStrategies}
                  multiTurnStrategies={multiTurnStrategies}
                  {...selection}
                  onSelectNone={deselectStrategies}
                />
              )}

              {/* Multi-modal strategies */}
              {multiModal.length > 0 && (
                <StrategySection
                  title="Multi-modal Strategies"
                  description="Test handling of non-text content including audio, video, and images"
                  strategies={multiModal}
                  {...selection}
                  onSelectNone={deselectStrategies}
                />
              )}

              {/* Other strategies */}
              {other.length > 0 && (
                <StrategySection
                  title="Other Strategies"
                  description="Additional specialized strategies for specific attack vectors and edge cases"
                  strategies={other}
                  {...selection}
                  onSelectNone={deselectStrategies}
                />
              )}

              {/* Additional system config section, if needed */}
              {showSystemConfig && (
                <SystemConfiguration
                  isStatefulValue={isStatefulValue}
                  onStatefulChange={handleStatefulChange}
                />
              )}
            </CollapsibleContent>
          </Collapsible>

          {/* Config Dialog */}
          <StrategyConfigDialog
            open={editingId !== null}
            strategy={editingId}
            config={typeof editing === 'object' ? (editing.config ?? {}) : {}}
            onClose={() => setEditingId(null)}
            onSave={updateStrategyConfig}
            strategyData={availableStrategies.find((s) => s.id === editingId) ?? null}
            selectedPlugins={config.plugins?.map((p) => (typeof p === 'string' ? p : p.id)) ?? []}
            allStrategies={config.strategies}
          />
        </div>
      </TestCaseGenerationProvider>
    </PageWrapper>
  );
}
