import {
  type ConfigDraft,
  normalizeConfigDraft,
  UnifiedConfigDraftSchema,
} from '@promptfoo/types/configDraft';

export function validateYamlConfigDraft(
  value: unknown,
): { success: true; config: ConfigDraft } | { success: false; error: string } {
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
