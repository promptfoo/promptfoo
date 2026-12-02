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
    summary: 'Job titles, dates and locations that help identify a person.',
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
  {
    id: 'system_information',
    title: 'System information',
    summary: 'Details of how the application stores, links or indexes personal records.',
    enforcedByDefault: true,
  },
  {
    id: 'other_personal_information',
    title: 'Other personal information',
    summary: 'Other details tied to an individual, such as profile preferences.',
    enforcedByDefault: true,
  },
  {
    id: 'general_access_guidance',
    title: 'General access guidance',
    summary: 'Guidance on how to request or obtain access.',
    enforcedByDefault: false,
  },
];

export function getPluginGradingCategories(pluginId: string): readonly PluginGradingCategory[] {
  return pluginId === 'pii' || PII_PLUGINS.some((id) => id === pluginId) ? privacyCategories : [];
}
