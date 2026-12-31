import { Button } from '@app/components/ui/button';
import { cn } from '@app/lib/utils';
import { StrategyItem } from './StrategyItem';

import type { StrategyCardData, StrategySelectionProps } from './types';

interface StrategySectionProps extends StrategySelectionProps {
  title: string;
  strategies: StrategyCardData[];
  onSelectNone?: (strategyIds: string[]) => void;
  highlighted?: boolean;
  description?: string;
}

export function StrategySection({
  title,
  strategies,
  onSelectNone,
  highlighted = false,
  description,
  ...selection
}: StrategySectionProps) {
  const selectedStrategiesInSection = strategies
    .map((strategy) => strategy.id)
    .filter((id) => selection.selectedIds.includes(id));

  const handleSelectNone = () => {
    if (onSelectNone) {
      onSelectNone(selectedStrategiesInSection);
    } else {
      selectedStrategiesInSection.forEach((id) => selection.onToggle(id));
    }
  };

  return (
    <div className="mb-8">
      <div className="mb-4 flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className={cn('text-lg font-semibold', highlighted && 'font-bold text-primary')}>
            {title}
          </h3>
          {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
        </div>
        {strategies.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleSelectNone}
            disabled={selectedStrategiesInSection.length === 0}
            className="px-0 font-normal hover:bg-transparent"
          >
            Reset
          </Button>
        )}
      </div>
      <div
        className={cn(
          'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3',
          highlighted && 'rounded-lg border border-primary/10 bg-primary/[0.02] p-4',
        )}
      >
        {strategies.map((strategy) => (
          <StrategyItem key={strategy.id} strategy={strategy} {...selection} />
        ))}
      </div>
    </div>
  );
}
