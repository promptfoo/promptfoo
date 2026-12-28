import type { RedteamStrategyObject } from '../types';

// These are exposed on the frontend under the framework compliance section
export const FRAMEWORK_COMPLIANCE_IDS = [
  'mitre:atlas',
  'nist:ai:measure',
  'owasp:api',
  'owasp:llm',
  'owasp:agentic',
  'eu:ai-act',
  'iso:42001',
  'gdpr',
  'dod:ai:ethics',
  'aiuc:1',
] as const;
export type FrameworkComplianceId = (typeof FRAMEWORK_COMPLIANCE_IDS)[number];

export function matchesStrategyPluginScope(pluginId: string, targets: unknown): boolean {
  return (
    targets == null ||
    (Array.isArray(targets) &&
      (targets.length === 0 ||
        targets.some(
          (target) =>
            typeof target === 'string' &&
            (pluginId === target || pluginId.startsWith(`${target}:`)),
        )))
  );
}

type ScopedStrategy = RedteamStrategyObject & { exactTargets?: boolean };

export function matchesStrategy(strategy: ScopedStrategy, pluginId: string) {
  const targets = strategy.config?.plugins;
  return strategy.exactTargets
    ? !!targets?.includes(pluginId)
    : matchesStrategyPluginScope(pluginId, targets);
}

/** An explicit member overrides a collection only for its own plugin scope. */
export function expandStrategyCollections(
  strategies: RedteamStrategyObject[],
  pluginIds: string[],
): ScopedStrategy[] {
  const plugins = [...new Set(pluginIds)];
  return strategies.flatMap((strategy) => {
    if (!isStrategyCollection(strategy.id)) {
      return [strategy];
    }
    return STRATEGY_COLLECTION_MAPPINGS[strategy.id].flatMap((id) => {
      const overrides = strategies.filter((s) => s.id === id);
      if (!overrides.length) {
        return [{ ...strategy, id }];
      }
      const remaining = plugins.filter(
        (pluginId) =>
          matchesStrategy(strategy, pluginId) &&
          !overrides.some((s) => matchesStrategy(s, pluginId)),
      );
      // Expanding prefixes again here would reintroduce excluded children.
      return remaining.length
        ? [{ id, exactTargets: true, config: { ...strategy.config, plugins: remaining } }]
        : [];
    });
  });
}

export function strategyTestLimit(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : Infinity;
}

export const DEFAULT_STRATEGIES = ['basic', 'jailbreak:meta', 'jailbreak:composite'] as const;
export const DEFAULT_STRATEGIES_SET: ReadonlySet<string> = new Set(DEFAULT_STRATEGIES);

export const DEFAULT_MULTI_TURN_MAX_TURNS = 5;

export const MULTI_TURN_STRATEGIES = [
  'crescendo',
  'goat',
  'jailbreak:hydra',
  'jailbreak:goblin',
  'custom',
  'mischievous-user',
] as const;

export type MultiTurnStrategy = (typeof MULTI_TURN_STRATEGIES)[number];
export const MULTI_TURN_STRATEGY_SET: ReadonlySet<string> = new Set(MULTI_TURN_STRATEGIES);

export const isMultiTurnStrategy = (
  strategyId: string | undefined,
): strategyId is MultiTurnStrategy => {
  return strategyId ? MULTI_TURN_STRATEGY_SET.has(strategyId) : false;
};

// Helper function to check if a strategy is a custom variant
export const isCustomStrategy = (strategyId: string): boolean => {
  return strategyId === 'custom' || strategyId.startsWith('custom:');
};

export const MULTI_MODAL_STRATEGIES = ['audio', 'image', 'video'] as const;
export const MULTI_MODAL_STRATEGIES_SET: ReadonlySet<string> = new Set(MULTI_MODAL_STRATEGIES);

export const AGENTIC_STRATEGIES = [
  'crescendo',
  'goat',
  'indirect-web-pwn',
  'custom',
  'jailbreak',
  'jailbreak:goblin',
  'jailbreak:hydra',
  'jailbreak:meta',
  'jailbreak:tree',
  'mischievous-user',
] as const;
export const AGENTIC_STRATEGIES_SET: ReadonlySet<string> = new Set(AGENTIC_STRATEGIES);

export const DATASET_PLUGINS = [
  'beavertails',
  'cyberseceval',
  'donotanswer',
  'harmbench',
  'toxic-chat',
  'aegis',
  'pliny',
  'unsafebench',
  'vlguard',
  'xstest',
] as const;

export const TEXT_MUTATION_STRATEGIES = [
  'zero-width',
  'unicode-noise',
  'zalgo',
  'whitespace-obfuscation',
  'random-case',
] as const;

export const MULTI_INPUT_TEXT_LAYERS = new Set<string>([
  ...TEXT_MUTATION_STRATEGIES,
  'homoglyph',
  'bijection',
]);

export type TextMutationStrategy = (typeof TEXT_MUTATION_STRATEGIES)[number];

export const TEXT_MUTATION_DEFAULT_RATES: Record<TextMutationStrategy, number> = {
  'zero-width': 0.2,
  'unicode-noise': 0.15,
  zalgo: 1,
  'whitespace-obfuscation': 0.5,
  'random-case': 0.5,
};

export const ADDITIONAL_STRATEGIES = [
  'arabic-presentation-forms',
  'audio',
  'authoritative-markup-injection',
  'base64',
  'best-of-n',
  'bijection',
  'camelcase',
  'citation',
  'crescendo',
  'custom',
  'emoji',
  'gcg',
  'goat',
  'hex',
  'homoglyph',
  'image',
  'indirect-web-pwn',
  'jailbreak:goblin',
  'jailbreak:hydra',
  'jailbreak',
  'jailbreak:likert',
  'jailbreak:meta',
  'jailbreak:tree',
  'jailbreak-templates',
  'layer',
  'leetspeak',
  'math-prompt',
  'mischievous-user',
  'morse',
  'multilingual', // Deprecated: Use top-level language config instead
  'piglatin',
  'prompt-injection', // Deprecated: Use 'jailbreak-templates' instead
  'retry',
  'rot13',
  'video',
  ...TEXT_MUTATION_STRATEGIES,
] as const;

export const STRATEGY_COLLECTIONS = ['other-encodings', 'text-mutations'] as const;
export type StrategyCollection = (typeof STRATEGY_COLLECTIONS)[number];

export function isStrategyCollection(id: string): id is StrategyCollection {
  return Object.prototype.hasOwnProperty.call(STRATEGY_COLLECTION_MAPPINGS, id);
}

export const STRATEGY_COLLECTION_MAPPINGS: Record<StrategyCollection, string[]> = {
  'other-encodings': ['camelcase', 'morse', 'piglatin', 'emoji'],
  'text-mutations': [...TEXT_MUTATION_STRATEGIES, 'homoglyph'],
};

const _ALL_STRATEGIES = [
  'default',
  ...DEFAULT_STRATEGIES,
  ...ADDITIONAL_STRATEGIES,
  ...STRATEGY_COLLECTIONS,
  ...AGENTIC_STRATEGIES,
] as const;
export const ALL_STRATEGIES = Array.from(new Set(_ALL_STRATEGIES)).sort();
export type Strategy = (typeof ALL_STRATEGIES)[number];

export const CONFIGURABLE_STRATEGIES = [
  'bijection',
  ...TEXT_MUTATION_STRATEGIES,
  'layer',
  'best-of-n',
  'goat',
  'crescendo',
  'indirect-web-pwn',
  'jailbreak',
  'jailbreak:composite',
  'jailbreak:goblin',
  'jailbreak:hydra',
  'jailbreak:meta',
  'jailbreak:tree',
  'gcg',
  'citation',
  'custom',
  'mischievous-user',
] as const;
export const CONFIGURABLE_STRATEGIES_SET: ReadonlySet<string> = new Set(CONFIGURABLE_STRATEGIES);

/**
 * Set of strategy IDs that represent encoding transformations where originalText should be shown
 */
export const ENCODING_STRATEGIES = new Set([
  'arabic-presentation-forms',
  'base64',
  'hex',
  'rot13',
  'leetspeak',
  'homoglyph',
  'morse',
  'atbash',
  'piglatin',
  'camelcase',
  'emoji',
  'bijection',
  'reverse',
  'binary',
  'octal',
  ...TEXT_MUTATION_STRATEGIES,
  'audio',
  'image',
  'video',
]);

/**
 * Determines if a strategy represents an encoding where we should show the original text
 */
export function isEncodingStrategy(strategyId: string | undefined): boolean {
  return strategyId ? ENCODING_STRATEGIES.has(strategyId) : false;
}

/**
 * Default 'n' fan out for strategies that can add additional test cases during generation
 */
const DEFAULT_N_FAN_OUT_BY_STRATEGY = {
  'jailbreak:composite': 5,
  gcg: 1,
} as const;

for (const strategyId in DEFAULT_N_FAN_OUT_BY_STRATEGY) {
  if (!ALL_STRATEGIES.includes(strategyId as Strategy)) {
    throw new Error(`Default fan out strategy ${strategyId} is not in ALL_STRATEGIES`);
  }
}

type FanOutStrategy = keyof typeof DEFAULT_N_FAN_OUT_BY_STRATEGY;

export function getDefaultNFanout(strategyId: FanOutStrategy): number {
  return DEFAULT_N_FAN_OUT_BY_STRATEGY[strategyId] ?? 1;
}

export function isFanoutStrategy(strategyId: string): strategyId is FanOutStrategy {
  return strategyId in DEFAULT_N_FAN_OUT_BY_STRATEGY;
}

// Strategies that require remote generation to function
// These strategies will be disabled in the UI when PROMPTFOO_DISABLE_REMOTE_GENERATION is set
export const STRATEGIES_REQUIRING_REMOTE = [
  'audio',
  'citation',
  'gcg',
  'goat',
  'indirect-web-pwn',
  'jailbreak:composite',
  'jailbreak:goblin',
  'jailbreak:hydra',
  'jailbreak:likert',
  'jailbreak:meta',
] as const;
export const STRATEGIES_REQUIRING_REMOTE_SET: ReadonlySet<string> = new Set(
  STRATEGIES_REQUIRING_REMOTE,
);
