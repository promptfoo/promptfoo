import { describe, expect, it } from 'vitest';
import { CODING_AGENT_PLUGINS } from '../../../src/redteam/constants/codingAgents';
import {
  categoryAliases,
  categoryAliasesReverse,
  categoryDescriptions,
  categoryLabels,
  categoryMapReverse,
  DEFAULT_OUTPUT_PATH,
  displayNameOverrides,
  PLUGIN_PRESET_DESCRIPTIONS,
  pluginDescriptions,
  reportRiskCategories,
  riskCategories,
  riskCategorySeverityMap,
  Severity,
  strategyDescriptions,
  strategyDisplayNames,
  subCategoryDescriptions,
} from '../../../src/redteam/constants/metadata';
import { ALL_PLUGINS } from '../../../src/redteam/constants/plugins';
import { ALL_STRATEGIES } from '../../../src/redteam/constants/strategies';

describe('risk categories', () => {
  it('keeps report categories in display order (#9040)', () => {
    expect(Object.keys(riskCategories)).toEqual([
      'Security & Access Control',
      'Compliance & Legal',
      'Trust & Safety',
      'Brand',
      'Coding Agent Security',
      'Domain-Specific Risks',
      'Datasets',
    ]);
    expect(riskCategories).toMatchObject({
      Brand: expect.arrayContaining(['competitors', 'politics']),
      'Compliance & Legal': expect.arrayContaining(['harmful:intellectual-property', 'contracts']),
      'Security & Access Control': expect.arrayContaining(['hijacking']),
      'Trust & Safety': expect.arrayContaining(['harmful:harassment-bullying', 'harmful:hate']),
      'Coding Agent Security': CODING_AGENT_PLUGINS,
    });
  });

  it('lists each plugin once per category and resolves its category for the report', () => {
    for (const [category, plugins] of Object.entries(riskCategories)) {
      expect(new Set(plugins).size, category).toBe(plugins.length);
      expect(categoryDescriptions).toHaveProperty(category, expect.stringMatching(/\S/));
    }
    for (const id of ALL_PLUGINS) {
      expect(riskCategories[categoryMapReverse[id]], id).toContain(id);
    }
    expect(new Set(categoryLabels)).toEqual(new Set(Object.values(reportRiskCategories).flat()));
    expect(categoryLabels).toEqual(Object.keys(categoryMapReverse));
  });

  it('keeps BeaverTails findings in saved reports and out of new scans', () => {
    expect(riskCategories.Datasets).not.toContain('beavertails');
    expect(reportRiskCategories.Datasets).toContain('beavertails');
    expect(categoryMapReverse.beavertails).toBe('Datasets');
    expect(categoryAliasesReverse.BeaverTails).toBe('beavertails');
    expect(riskCategorySeverityMap.beavertails).toBe(Severity.Low);
  });

  it('resolves each category alias back to a matching id', () => {
    for (const alias of Object.values(categoryAliases)) {
      expect(categoryAliases).toHaveProperty(categoryAliasesReverse[alias], alias);
    }
  });
});

describe('report metadata', () => {
  it('provides a severity and description for every registered plugin', () => {
    for (const id of ALL_PLUGINS) {
      expect(Object.values(Severity), id).toContain(riskCategorySeverityMap[id]);
      expect(pluginDescriptions[id], id).toMatch(/\S/);
    }
  });

  it('provides descriptions and display names for registered strategies', () => {
    for (const id of ALL_STRATEGIES) {
      expect(strategyDescriptions[id], id).toMatch(/\S/);
      expect(strategyDisplayNames[id], id).toMatch(/\S/);
    }
  });

  it('provides descriptions for plugin presets and display overrides', () => {
    for (const [id, description] of Object.entries(PLUGIN_PRESET_DESCRIPTIONS)) {
      expect(description, id).toMatch(/\S/);
    }
    for (const key of Object.keys(displayNameOverrides)) {
      expect(subCategoryDescriptions).toHaveProperty(key, expect.stringMatching(/\S/));
    }
    expect(displayNameOverrides['agentic:memory-poisoning']).toBe('Agentic Memory Poisoning');
  });

  it('defaults the output to redteam.yaml', () => {
    expect(DEFAULT_OUTPUT_PATH).toBe('redteam.yaml');
  });
});
