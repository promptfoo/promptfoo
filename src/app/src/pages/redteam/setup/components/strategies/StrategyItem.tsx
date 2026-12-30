import { Badge } from '@app/components/ui/badge';
import { Button } from '@app/components/ui/button';
import { Card } from '@app/components/ui/card';
import { Checkbox } from '@app/components/ui/checkbox';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { cn } from '@app/lib/utils';
import {
  AGENTIC_STRATEGIES_SET,
  CONFIGURABLE_STRATEGIES_SET,
  DEFAULT_STRATEGIES_SET,
  MULTI_MODAL_STRATEGIES_SET,
} from '@promptfoo/redteam/constants';
import { Lock, Settings } from 'lucide-react';
import { TestCaseGenerateButton } from '../TestCaseDialog';
import { useStrategyTestGeneration } from './useStrategyTestGeneration';

import type { StrategyCardData, StrategySelectionProps } from './types';

interface StrategyItemProps extends StrategySelectionProps {
  strategy: StrategyCardData;
}

export function StrategyItem({
  strategy,
  selectedIds,
  onToggle,
  onConfigClick,
  isStrategyDisabled,
  isRemoteGenerationDisabled,
  isStrategyAuthGated,
  isStrategyConfigured,
}: StrategyItemProps) {
  const { id, name, subtitle } = strategy;
  const { handleTestCaseGeneration, isGenerating, isCurrentStrategy, previewDisabledReason } =
    useStrategyTestGeneration(id);
  const isSelected = selectedIds.includes(id);
  const isDisabled = isStrategyDisabled(id);
  const needsRemote = isDisabled && isRemoteGenerationDisabled;
  const requiresConfig = isSelected && isStrategyConfigured?.(id) === false;
  const hasSettingsButton = requiresConfig || (isSelected && CONFIGURABLE_STRATEGIES_SET.has(id));
  const previewUnavailable = ['retry', 'other-encodings'].includes(id);

  let tooltipTitle = `Generate an example test case using the ${name} Strategy.`;
  if (requiresConfig) {
    const reason = id === 'custom' ? 'Strategy text is required' : 'Configuration is required';
    tooltipTitle = subtitle
      ? 'Configuration required. Click the settings icon to configure.'
      : `Configuration required: ${reason}. Click the settings icon to configure.`;
  } else if (previewUnavailable) {
    tooltipTitle = `Test case generation is not available for ${name} strategy.`;
  }

  function handleToggle() {
    if (!isDisabled) {
      onToggle(id);
    }
  }

  return (
    <Card
      className={cn(
        'relative flex select-none flex-col gap-3 p-4 transition-all',
        isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        !isDisabled && 'focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2',
        !isSelected && !isDisabled && 'hover:border-primary/50 hover:bg-muted/50',
        isSelected &&
          !requiresConfig &&
          cn(
            'border-primary bg-primary/[0.04] ring-1 ring-primary/20',
            !isDisabled && 'hover:bg-primary/[0.08]',
          ),
        isSelected &&
          requiresConfig &&
          cn(
            'border-destructive bg-destructive/[0.04] ring-1 ring-destructive/20',
            !isDisabled && 'hover:bg-destructive/[0.08]',
          ),
      )}
    >
      <button
        type="button"
        aria-label={name}
        aria-pressed={isSelected}
        aria-disabled={isDisabled}
        disabled={isDisabled}
        onClick={handleToggle}
        className="absolute inset-0 rounded-[inherit] focus-visible:outline-none"
      />

      <div className="pointer-events-none relative z-10 flex flex-1 flex-col gap-3">
        {/* Header: title + badges on left, checkbox on right */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {subtitle ? (
              <>
                <span className="text-base font-semibold">{name}</span>
                <p className="mt-0.5 text-sm font-medium text-muted-foreground">{subtitle}</p>
              </>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{name}</span>
                {DEFAULT_STRATEGIES_SET.has(id) && <Badge variant="secondary">Recommended</Badge>}
                {AGENTIC_STRATEGIES_SET.has(id) && (
                  <Badge className="border border-amber-500 bg-amber-500/10 text-amber-600 dark:text-amber-400">
                    Agent
                  </Badge>
                )}
                {MULTI_MODAL_STRATEGIES_SET.has(id) && (
                  <Badge className="border border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400">
                    Multi-modal
                  </Badge>
                )}
                {needsRemote && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="pointer-events-auto rounded border border-destructive/30 bg-destructive/10 px-1 py-0.5 text-[0.7rem] font-medium text-destructive">
                        Remote generation required
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      This strategy requires remote generation. Unset
                      PROMPTFOO_DISABLE_REMOTE_GENERATION or
                      PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION to enable.
                    </TooltipContent>
                  </Tooltip>
                )}
                {isDisabled && isStrategyAuthGated?.(id) && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Badge
                        variant="outline"
                        className="pointer-events-auto gap-1 text-muted-foreground"
                      >
                        <Lock className="size-2.5" />
                        Enterprise
                      </Badge>
                    </TooltipTrigger>
                    <TooltipContent>
                      This strategy is available in Promptfoo Enterprise
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
            )}
          </div>
          <Checkbox
            checked={isSelected}
            disabled={isDisabled}
            onCheckedChange={handleToggle}
            onClick={(e) => e.stopPropagation()}
            aria-hidden="true"
            tabIndex={-1}
            className="mt-0.5"
          />
        </div>

        {/* Description */}
        <p className="text-sm text-muted-foreground">{strategy.description}</p>
        {subtitle && needsRemote && (
          <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
            Requires remote generation. Unset PROMPTFOO_DISABLE_REMOTE_GENERATION to enable.
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="relative z-10 mt-auto flex items-center gap-2">
        <TestCaseGenerateButton
          onClick={handleTestCaseGeneration}
          disabled={
            isDisabled ||
            isGenerating ||
            requiresConfig ||
            previewUnavailable ||
            Boolean(previewDisabledReason)
          }
          isGenerating={isGenerating && isCurrentStrategy}
          size="small"
          tooltipTitle={previewDisabledReason ?? tooltipTitle}
        />

        {hasSettingsButton && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Configure ${name}`}
                className={cn(
                  'size-8',
                  requiresConfig
                    ? 'text-destructive hover:bg-destructive/10'
                    : 'opacity-60 hover:opacity-100',
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  onConfigClick(id);
                }}
              >
                <Settings className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{requiresConfig ? tooltipTitle : `Configure ${name}`}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </Card>
  );
}
