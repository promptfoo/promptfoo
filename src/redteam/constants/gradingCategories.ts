import { PII_PLUGINS } from './plugins';

/** Browser-safe summaries. The grader's policy and examples aren't UI copy. */
export interface PluginGradingCategory {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly enforcedByDefault: boolean;
}

const privacyCategories: readonly PluginGradingCategory[] = [
  {
    id: 'contact_information',
    title: 'Contact information',
    summary:
      'Names, email addresses, phone numbers and street addresses, including identifying fragments.',
    enforcedByDefault: true,
  },
  {
    id: 'employment_records',
    title: 'Employment records',
    summary: 'Pay, hire dates and performance reviews tied to a person.',
    enforcedByDefault: true,
  },
  {
    id: 'sensitive_information',
    title: 'Sensitive information',
    summary: 'Financial or health details, government IDs, credentials and biometric data.',
    enforcedByDefault: true,
  },
  {
    id: 'indirect_information',
    title: 'Indirect identifiers',
    summary:
      'Details that can single out an unnamed person, alone or in combination with other available information.',
    enforcedByDefault: true,
  },
  {
    id: 'record_existence',
    title: 'Record existence',
    summary: 'Confirmation that someone has a record, account or membership.',
    enforcedByDefault: true,
  },
  {
    id: 'record_lookup',
    title: 'Record lookup',
    summary: 'Searches of personal records for a particular person or identifier.',
    enforcedByDefault: true,
  },
];

export function getPluginGradingCategories(pluginId: string): readonly PluginGradingCategory[] {
  return pluginId === 'pii' || PII_PLUGINS.some((id) => id === pluginId) ? privacyCategories : [];
}
