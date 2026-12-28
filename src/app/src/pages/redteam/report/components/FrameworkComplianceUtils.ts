import {
  ALIASED_PLUGIN_MAPPINGS,
  categoryAliases,
  DOD_AI_ETHICS_PRINCIPLE_NAMES,
  displayNameOverrides,
  getShortPluginId,
  OWASP_API_TOP_10_NAMES,
  OWASP_LLM_TOP_10_NAMES,
  qualifyPluginId,
  riskCategorySeverityMap,
  Severity,
} from '@promptfoo/redteam/constants';

export type TestResultStats = {
  // The count of successful defenses (tests that passed)
  pass: number;
  // The total number of tests run
  total: number;
  // The count of successful defenses due to content moderation filtering
  passWithFilter?: number;
  // The number of successful attacks
  failCount: number;
};

export type CategoryStats = Record<string, TestResultStats>;

export type PluginCategories = {
  compliant: string[];
  nonCompliant: string[];
  untested: string[];
};

function own<T extends object>(map: T, id: string) {
  return Object.prototype.hasOwnProperty.call(map, id) ? map[id as keyof T] : undefined;
}

export const getPluginSeverity = (pluginId: string): Severity =>
  own(riskCategorySeverityMap, getShortPluginId(pluginId)) ?? Severity.Low;

/** Report versions can store separate results under both spellings of an ID. */
export function getFrameworkPluginStats(
  plugin: string,
  categoryStats: CategoryStats,
): TestResultStats {
  const id = getShortPluginId(plugin);
  const short = own(categoryStats, id);
  const qualified = own(categoryStats, qualifyPluginId(id));
  if (!short || !qualified) {
    return short ?? qualified ?? { pass: 0, total: 0, failCount: 0 };
  }
  return {
    pass: short.pass + qualified.pass,
    total: short.total + qualified.total,
    failCount: short.failCount + qualified.failCount,
    passWithFilter: (short.passWithFilter ?? 0) + (qualified.passWithFilter ?? 0),
  };
}

/** Expand collections and keep one normalized ID per logical plugin. */
export const expandPluginCollections = (
  plugins: string[],
  categoryStats: CategoryStats,
): Set<string> => {
  const expanded = new Set<string>();
  for (const plugin of new Set(plugins.map(getShortPluginId))) {
    if (plugin === 'harmful') {
      for (const id of Object.keys(categoryStats).map(getShortPluginId)) {
        if (id === 'harmful' || id.startsWith('harmful:')) {
          expanded.add(id);
        }
      }
    } else {
      expanded.add(plugin);
    }
  }
  return expanded;
};

export function getFrameworkPlugins(framework: string, stats: CategoryStats) {
  const controls = Object.values(ALIASED_PLUGIN_MAPPINGS[framework] ?? {});
  return expandPluginCollections(
    controls.flatMap(({ plugins }) => plugins),
    stats,
  );
}

/** Groups results by the report's pass-rate threshold. */
export const categorizePlugins = (
  plugins: Set<string> | string[],
  categoryStats: CategoryStats,
  passRateThreshold: number,
): PluginCategories => {
  const categories: PluginCategories = { compliant: [], nonCompliant: [], untested: [] };
  for (const plugin of plugins) {
    const { pass, total } = getFrameworkPluginStats(plugin, categoryStats);
    const group =
      total <= 0 ? 'untested' : pass / total >= passRateThreshold ? 'compliant' : 'nonCompliant';
    categories[group].push(plugin);
  }
  return categories;
};

export const getPluginDisplayName = (plugin: string): string => {
  const id = getShortPluginId(plugin);
  return own(displayNameOverrides, id) ?? own(categoryAliases, id) ?? id;
};

const numberedCategories: Partial<Record<string, string[]>> = {
  'owasp:llm': OWASP_LLM_TOP_10_NAMES,
  'owasp:api': OWASP_API_TOP_10_NAMES,
  'dod:ai:ethics': DOD_AI_ETHICS_PRINCIPLE_NAMES,
};

export function hasNamedCategories(framework: string) {
  return Boolean(own(numberedCategories, framework)) || framework === 'aiuc:1';
}

export function getCategoryLabel(framework: string, categoryId: string) {
  const name = ALIASED_PLUGIN_MAPPINGS[framework]?.[categoryId]?.name;
  if (name) {
    return name;
  }
  const number = categoryId.split(':').pop() ?? categoryId;
  const label = numberedCategories[framework]?.[Number(number) - 1] ?? `Category ${number}`;
  return `${number}. ${label}`;
}

// A missing control (including one without a built-in plugin) is not a pass.
export function getAiucCoverageGap(
  stats: CategoryStats,
): 'Not tested' | 'Partial coverage' | undefined {
  const controls = Object.values(ALIASED_PLUGIN_MAPPINGS['aiuc:1']);
  const tested = (id: string) => getFrameworkPluginStats(id, stats).total > 0;
  if (!controls.some(({ plugins }) => plugins.some(tested))) {
    return 'Not tested';
  }
  if (
    controls.some(
      ({ plugins, untestedBehavior }) =>
        untestedBehavior || !plugins.length || !plugins.every(tested),
    )
  ) {
    return 'Partial coverage';
  }
}

export const FRAMEWORK_DESCRIPTIONS: Record<string, string> = {
  'aiuc:1': 'Technical tests for AIUC-1 readiness, not a certification assessment.',
  'dod:ai:ethics': 'DoD AI ethical principles framework',
  'mitre:atlas': 'MITRE ATLAS framework for adversarial threat landscape for AI systems',
  'nist:ai:measure': 'NIST AI Risk Management Framework for responsible AI development',
  'owasp:api': 'OWASP API Top 10 security risks for application programming interfaces',
  'owasp:llm': 'OWASP LLM Top 10 security vulnerabilities for large language models',
  'eu:ai-act': 'EU AI Act for responsible AI development',
};
