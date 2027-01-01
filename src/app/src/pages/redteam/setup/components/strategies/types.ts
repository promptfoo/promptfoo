import type { Strategy } from '@promptfoo/redteam/constants';

export interface StrategyCardData {
  id: Strategy;
  name: string;
  description: string;
  subtitle?: string;
}

export interface StrategySelectionProps {
  selectedIds: string[];
  onToggle: (id: string) => void;
  onConfigClick: (id: string) => void;
  isStrategyDisabled: (id: string) => boolean;
  isRemoteGenerationDisabled: boolean;
  isStrategyAuthGated?: (id: string) => boolean;
  isStrategyConfigured?: (id: string) => boolean;
}
