/**
 * Registry of agentic attack providers that support per-turn/per-iteration layer transforms.
 *
 * These are strategies internally implemented as providers that orchestrate
 * adversarial attacks over multiple iterations or turns.
 *
 * Two categories:
 *
 * 1. **Multi-turn conversation** (hydra, goblin, crescendo, goat, custom):
 *    - Target sees all previous messages (conversation context)
 *    - Uses hybrid format: text history + audio/image current turn
 *
 * 2. **Multi-attempt single-turn** (meta, tree):
 *    - Each iteration is independent (target sees one message per attempt)
 *    - Transforms each single message directly (no hybrid format needed)
 *
 * Note: This is a subset of MULTI_TURN_STRATEGIES + AGENTIC_STRATEGIES.
 * Not all strategies support per-turn transforms:
 * - simba: Different architecture, not yet supported
 * - mischievous-user: Different implementation pattern
 */

/**
 * Attack providers that support per-turn/per-iteration layer transforms.
 *
 * These providers:
 * 1. Accept `_perTurnLayers` config to apply transforms per turn/iteration
 * 2. Multi-turn: Send hybrid payloads (text history + audio/image current turn)
 * 3. Single-turn iterative: Send transformed single message
 * 4. Store promptAudio/promptImage in redteamHistory for UI rendering
 */
export const ATTACK_PROVIDER_IDS = [
  // Multi-turn conversation (hybrid format with history)
  'hydra', // jailbreak:hydra
  'goblin', // jailbreak:goblin
  'crescendo',
  'goat',
  'custom',
  // Multi-attempt single-turn (direct transform, no history)
  'iterative', // jailbreak (base)
  'iterative:meta', // jailbreak:meta
  'iterative:tree', // jailbreak:tree
] as const;

export type AttackProviderId = (typeof ATTACK_PROVIDER_IDS)[number];

const PROVIDER_PREFIX = 'promptfoo:redteam:';

function resolveJailbreakAlias(id: string): string {
  if (id === 'jailbreak') {
    return 'iterative';
  }
  if (!id.startsWith('jailbreak:')) {
    return id;
  }

  const variant = id.slice('jailbreak:'.length);
  return variant === 'meta' || variant === 'tree' ? `iterative:${variant}` : variant;
}

/** Recognize short, qualified, and strategy IDs that support per-turn transforms. */
export function isAttackProvider(id: string): boolean {
  const provider = resolveJailbreakAlias(id.replace(PROVIDER_PREFIX, ''));
  return ATTACK_PROVIDER_IDS.includes(
    (provider.startsWith('custom:') ? 'custom' : provider) as AttackProviderId,
  );
}

/** Expand strategy aliases, preserving provider IDs that are already qualified. */
export function getAttackProviderFullId(id: string): string {
  if (id.startsWith(PROVIDER_PREFIX)) {
    return id;
  }

  return PROVIDER_PREFIX + (id.startsWith('custom:') ? 'custom' : resolveJailbreakAlias(id));
}
