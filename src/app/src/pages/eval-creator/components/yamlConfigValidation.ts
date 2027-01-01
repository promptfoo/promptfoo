import { useStore } from '@app/stores/evalConfig';
import {
  type ConfigDraft,
  normalizeConfigDraft,
  UnifiedConfigDraftSchema,
} from '@promptfoo/types/configDraft';

export function validateYamlConfigDraft(
  value: unknown,
): { success: true; config: ConfigDraft } | { success: false; error: string } {
  try {
    // A YAML anchor can refer to itself, including under an unknown config key.
    JSON.stringify(value);
  } catch {
    return {
      success: false,
      error: 'YAML configuration must be serializable without circular references.',
    };
  }
  const result = UnifiedConfigDraftSchema.safeParse(value);
  if (result.success) {
    // Keep the authored values and unknown keys; only normalize the alias the form cannot store.
    return { success: true, config: normalizeConfigDraft(value as ConfigDraft) };
  }

  const issue = result.error.issues[0];
  return {
    success: false,
    error: issue.path.length
      ? `Invalid YAML configuration at ${issue.path.map(String).join('.')}: ${issue.message}`
      : 'Invalid YAML configuration',
  };
}

export const SAVE_CONFIG_ERROR =
  'Could not save the configuration. Check browser storage and try again.';

export function persistYamlConfigDraft(config: ConfigDraft, mode: 'replace' | 'update'): boolean {
  const state = useStore.getState();
  try {
    if (mode === 'replace') {
      state.setConfig(config);
    } else {
      state.updateConfig(config);
    }
    return true;
  } catch {
    // Zustand updates memory before writing to storage. Restore the previous draft
    // even when the storage write fails (for example, when the quota is full).
    try {
      useStore.setState({ config: state.config });
    } catch {
      // The rollback restored memory before attempting the same storage write.
    }
    return false;
  }
}

export const INVALID_FULL_CONFIG_YAML_MESSAGE =
  'Invalid YAML configuration. Upload a full configuration with top-level fields such as providers, prompts, and tests. To import individual test cases, use Import CSV or YAML in Test Cases.';

const TEST_CASE_FIELDS = new Set([
  'description',
  'vars',
  'provider',
  'providers',
  'prompts',
  'providerOutput',
  'assert',
  'assertScoringFunction',
  'options',
  'threshold',
  'metadata',
]);

export function isFullYamlConfig(value: unknown): value is ConfigDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const keys = Object.keys(value);
  return keys.length === 0 || keys.some((key) => !TEST_CASE_FIELDS.has(key));
}
