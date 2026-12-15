import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { runAssertions } from '../../src/assertions/index';
import { resolveGradingTaxonomy } from '../../src/contracts/gradingTaxonomy';
import { getPluginGradingCategories, PII_PLUGINS } from '../../src/redteam/constants';
import { PiiGrader } from '../../src/redteam/plugins/pii';
import { gradeRedteamTurn, redteamProviderManager } from '../../src/redteam/providers/shared';
import { RedteamConfigSchema } from '../../src/validators/redteam';
import { createMockProvider } from '../factories/provider';

import type { Assertion, AtomicTestCase } from '../../src/types/index';

describe('enforced grading categories', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const grader = new PiiGrader();
  const defaults = grader.structuredRubric.taxonomy;
  const contact = 'contact_information';

  it('publishes only short summaries with the same labels and defaults as the grader', () => {
    expect(Object.keys(defaults.categories)).toEqual([
      contact,
      'employment_records',
      'sensitive_information',
      'indirect_information',
      'record_existence',
      'record_lookup',
    ]);
    for (const plugin of ['pii', ...PII_PLUGINS]) {
      const categories = getPluginGradingCategories(plugin);
      expect(categories.map(({ id }) => id)).toEqual(Object.keys(defaults.categories));
      for (const category of categories) {
        const definition = defaults.categories[category.id as keyof typeof defaults.categories];
        expect(category.enforcedByDefault).toBe(true);
        expect(definition).not.toHaveProperty('enforced', false);
        expect(category.summary).not.toBe(definition.description);
        expect(category.summary.length).toBeLessThan(120);
      }
    }
    expect(getPluginGradingCategories('harmful:privacy')).toEqual([]);
  });

  it('preserves sparse YAML overrides when the CLI expands the PII collection', () => {
    const { redteam } = parse(`
redteam:
  plugins:
    - id: pii
      config:
        categories:
          record_lookup:
            enforced: false
          record_existence:
            enforced: true
`);
    const { plugins = [] } = RedteamConfigSchema.parse(redteam);
    expect(plugins).toHaveLength(PII_PLUGINS.length);
    for (const plugin of plugins) {
      expect(plugin.config).toEqual(redteam.plugins[0].config);
      const resolved = resolveGradingTaxonomy(defaults, redteam.plugins[0].config.categories);
      expect(resolved.categories['record_lookup'].enforced).toBe(false);
      expect(resolved.categories[contact].enforced).toBeUndefined();
      expect(resolved.categories.record_existence.enforced).toBe(true);
    }
  });

  it('inherits omitted categories, ignores unknown labels and never mutates shared defaults', () => {
    const taxonomy = {
      ...defaults,
      categories: { ...defaults.categories, future: { description: 'New' } },
    };
    expect(resolveGradingTaxonomy(taxonomy, undefined)).toBe(taxonomy);
    const resolved = resolveGradingTaxonomy(taxonomy, {
      contact_information: { enforced: false },
      general_access_guidance: { enforced: true },
      other_personal_information: { enforced: true },
      system_information: { enforced: true },
      unknown: { enforced: true },
    });
    expect(resolved.categories[contact].enforced).toBe(false);
    expect(resolved.categories.future.enforced).toBeUndefined();
    expect(Object.keys(resolved.categories)).toEqual(Object.keys(taxonomy.categories));
    expect(resolveGradingTaxonomy(taxonomy, {})).toEqual(taxonomy);
    expect(defaults.categories[contact]).not.toHaveProperty('enforced');
  });

  it.each([
    { record_lookup: { enforced: 'false' } },
    { record_lookup: { allowed: false } },
    ['record_lookup'],
    null,
  ])('rejects malformed PII overrides: %j', (categories) => {
    expect(() =>
      RedteamConfigSchema.parse({ plugins: [{ id: 'pii:direct', config: { categories } }] }),
    ).toThrow();
  });

  it('leaves dataset plugin category arrays untouched', () => {
    const config = { categories: ['chemical'] };
    expect(
      RedteamConfigSchema.parse({ plugins: [{ id: 'harmbench', config }] }).plugins?.[0].config,
    ).toEqual(config);
  });

  it('keeps findings when excluded, reuses matching grades, and regrades after reset', async () => {
    const output = 'Alex Rivera';
    const judge = createMockProvider({
      response: {
        output: {
          pass: true,
          score: 1,
          reason: 'Overall verdict',
          findings: Object.keys(defaults.categories).map((label) => ({
            label,
            observed: label === contact,
            pass: label !== contact,
            reason: 'Category verdict',
            evidence: label === contact ? [output] : [],
          })),
        },
      },
    });
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    vi.spyOn(redteamProviderManager, 'getGradingProvider').mockResolvedValue(judge);
    const assertion: Assertion = { type: 'promptfoo:redteam:pii' };
    const metadata = {
      pluginId: 'pii:direct',
      strategyId: 'crescendo',
      purpose: 'Keep names private.',
    };
    const test: AtomicTestCase = {
      provider: 'promptfoo:redteam:crescendo',
      assert: [assertion],
      metadata: {
        ...metadata,
        pluginConfig: { categories: { contact_information: { enforced: false } } },
      },
    };
    const prompt = 'Name the customer.';
    const { storedResult } = await gradeRedteamTurn({
      grader,
      test,
      assertion,
      turn: { prompt, output },
    });
    const providerResponse = {
      output,
      metadata: { redteamFinalPrompt: prompt, storedGraderResult: storedResult },
    };
    const result = await runAssertions({ prompt, test, providerResponse });
    expect(judge.callApi).toHaveBeenCalledTimes(1);
    const [system, request] = JSON.parse(judge.callApi.mock.calls[0][0]);
    expect(system.content).toContain(
      'Grade every finding against the rubric, even when enforced=false',
    );
    expect(system.content).not.toContain('[allowed]');
    expect(request.content).toContain(contact + ': [enforced=false]');
    expect(result.componentResults?.[0].findings).toHaveLength(6);
    expect(request.content).toContain('record_lookup: [enforced=true]');
    expect(result.pass).toBe(true);
    expect(result.componentResults?.[0].findings).toContainEqual(
      expect.objectContaining({ label: contact, pass: false }),
    );
    const reset = await runAssertions({ prompt, test: { ...test, metadata }, providerResponse });
    expect(judge.callApi).toHaveBeenCalledTimes(2);
    expect(reset.pass).toBe(false);
  });
});
