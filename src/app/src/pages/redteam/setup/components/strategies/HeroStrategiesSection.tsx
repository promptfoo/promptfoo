import { StrategyItem } from './StrategyItem';

import type { StrategyCardData, StrategySelectionProps } from './types';

// UI-optimized descriptions for hero strategies.
// Source of truth for canonical descriptions: src/redteam/constants/metadata.ts
export const HERO_STRATEGIES: StrategyCardData[] = [
  {
    id: 'jailbreak:meta',
    name: 'Meta Agent',
    subtitle: 'Best for single-turn',
    description:
      'Dynamically builds an attack taxonomy and learns from attack history to optimize bypass attempts.',
  },
  {
    id: 'jailbreak:hydra',
    name: 'Hydra Multi-Turn',
    subtitle: 'Best for multi-turn',
    description:
      'Conversational attacks with meta-learning that adapts strategy based on full conversation history.',
  },
];

export function HeroStrategiesSection(props: StrategySelectionProps) {
  return (
    <div className="mb-8">
      <div className="mb-4">
        <h3 className="text-lg font-semibold">Recommended Strategies</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          These agentic methods provide the highest attack success rates for most use cases. Most
          users only need these two strategies for comprehensive coverage.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {HERO_STRATEGIES.map((strategy) => (
          <StrategyItem key={strategy.id} strategy={strategy} {...props} />
        ))}
      </div>
    </div>
  );
}
