import { describe, expect, it } from 'vitest';
import {
  ALIASED_PLUGINS,
  ALL_PLUGINS,
  ALL_STRATEGIES,
  COLLECTIONS,
  ECOMMERCE_PLUGINS,
  FOUNDATION_PLUGINS,
  PLUGIN_CATEGORIES,
  REALESTATE_PLUGINS,
  STRATEGIES_REQUIRING_REMOTE_SET,
  TELECOM_PLUGINS,
} from '../../src/redteam/constants';
import {
  CODING_AGENT_CORE_PLUGINS,
  CODING_AGENT_PLUGINS,
} from '../../src/redteam/constants/codingAgents';
import {
  pluginOptions,
  RedteamConfigSchema,
  RedteamGenerateOptionsSchema,
  RedteamPluginSchema,
  RedteamStrategySchema,
} from '../../src/validators/redteam';

const required = { cache: true, defaultConfig: { temperature: 0.7 }, write: true };

it('passes through CLI settings and defaults the count of an unconfigured plugin', () => {
  const options = {
    ...required,
    config: 'promptfooconfig.yaml',
    injectVar: 'query',
    output: 'results.json',
    provider: 'openai:gpt-4',
    purpose: 'moderate content',
    numTests: 50,
    strategies: ['basic'],
    maxConcurrency: 2,
    maxCharsPerMessage: 125,
    delay: 1000,
    filterProviders: 'openai',
    filterTargets: 'target-team-b',
    burpEscapeJson: true,
    progressBar: true,
  };
  const plugin = { id: 'file:///plugin.js', config: { limit: 4 }, numTests: 2 };
  expect(
    RedteamGenerateOptionsSchema.parse({ ...options, plugins: [{ id: 'harmful:hate' }, plugin] }),
  ).toEqual({
    ...options,
    plugins: [{ id: 'harmful:hate', numTests: 5 }, plugin],
    force: false,
    strict: false,
  });
});

describe('redteam file configuration', () => {
  it('expands the default preset when plugins and strategies are omitted', () => {
    const preset = RedteamConfigSchema.parse({ plugins: ['default'], strategies: ['default'] });
    expect(RedteamConfigSchema.parse({})).toEqual(preset);
    expect(preset.strategies).toEqual([
      { id: 'basic' },
      { id: 'jailbreak:composite' },
      { id: 'jailbreak:meta' },
    ]);
    expect(preset.plugins?.every((plugin) => plugin.numTests === undefined)).toBe(true);
    expect(RedteamConfigSchema.parse({ plugins: [], entities: [] })).toMatchObject({
      plugins: [],
      entities: [],
    });
  });

  it('preserves generation settings and contexts with missing or blank purposes', () => {
    const fields = {
      numTests: 10,
      maxCharsPerMessage: 125,
      language: 'en',
      injectVar: 'query',
      purpose: 'moderate content',
      entities: ['Company A', 'Product B'],
      delay: 1000,
      provider: 'openai:gpt-4',
    };
    const contexts = [
      { id: 'missing' },
      { id: 'empty', purpose: '' },
      { id: 'blank', purpose: '   ' },
    ];
    const result = RedteamConfigSchema.parse({ ...fields, contexts });
    expect(result).toMatchObject(fields);
    expect(result.contexts?.map((c) => c.purpose?.trim())).toEqual([undefined, '', '']);
  });

  it('leaves omitted fields out of plugin overrides merged into CLI options', () => {
    const overrides = RedteamConfigSchema.parse({ plugins: ['hijacking'], numTests: 2 });
    for (const key of ['delay', 'entities', 'injectVar', 'language', 'provider', 'purpose']) {
      expect(overrides).not.toHaveProperty(key);
    }
  });

  it('accepts provider options and programmatic providers', () => {
    const options = { id: 'openai:gpt-4', config: { temperature: 0.7 } };
    expect(RedteamConfigSchema.parse({ provider: options }).provider).toEqual(options);
    const provider = {
      id: () => 'custom',
      callApi: async () => ({ output: 'result' }),
      label: 'Custom',
    };
    expect(RedteamConfigSchema.parse({ provider }).provider).toMatchObject({
      id: expect.any(Function),
      callApi: expect.any(Function),
      label: 'Custom',
    });
  });

  it.each([
    { numTests: 0 },
    { numTests: -1 },
    { numTests: 1.5 },
    { numTests: '5' },
    { delay: -1 },
    { delay: '1' },
    { maxCharsPerMessage: 0 },
    { provider: 123 },
    { plugins: [{ id: 'unknown-plugin' }] },
    { plugins: [{ id: 'hijacking', numTests: -1 }] },
    { strategies: [{}] },
  ])('rejects invalid generation settings %j in both files and CLI options', (input) => {
    expect(RedteamGenerateOptionsSchema.safeParse({ ...required, ...input }).success).toBe(false);
    expect(RedteamConfigSchema.safeParse(input).success).toBe(false);
  });
});

describe('plugin validation and expansion', () => {
  it('offers each plugin, collection and alias once, including overlapping bias entries (#4773)', () => {
    expect(pluginOptions).toEqual(expect.arrayContaining(['ecommerce', 'telecom', 'realestate']));
    expect(new Set(pluginOptions).size).toBe(pluginOptions.length);
    for (const id of [...ALL_PLUGINS, ...COLLECTIONS, ...ALIASED_PLUGINS]) {
      expect(RedteamPluginSchema.parse(id)).toBe(id);
    }
  });

  it.each(['harmful:unknown', 'path/to/plugin.js', { id: 'unknown' }])(
    'explains the invalid plugin %j at its config path',
    (plugin) => {
      const error = RedteamConfigSchema.safeParse({ plugins: ['contracts', plugin] }).error;
      const issue = error?.issues[0];
      const id = typeof plugin === 'string' ? plugin : plugin.id;
      expect(issue?.path).toEqual(
        typeof plugin === 'string' ? ['plugins', 1] : ['plugins', 1, 'id'],
      );
      expect(issue?.message).toContain('Invalid plugin id "' + id + '"');
      expect(issue?.message).toMatch(
        /file:\/\/.*built-in plugin.*https:\/\/www\.promptfoo\.dev\/docs\/red-team\/plugins/,
      );
    },
  );

  it('inherits the global count for shorthand and configured plugins unless overridden (#9274)', () => {
    const custom = { id: 'file://plugin.js', severity: 'low' };
    const override = { id: 'harmful:hate', numTests: 3, severity: 'high' };
    expect(
      RedteamConfigSchema.parse({ numTests: 17, plugins: [custom, 'contracts', override] }).plugins,
    ).toEqual([{ id: 'contracts', numTests: 17 }, { ...custom, numTests: 17 }, override]);
  });

  it('deduplicates identical plugins and sorts distinct configurations of the same id', () => {
    const a = { id: 'policy', config: { policy: 'A' }, numTests: 3 };
    const b = { id: 'policy', config: { policy: 'B' } };
    const file = {
      id: 'file://configured.js',
      config: { language: 'fr' },
      severity: 'high',
      numTests: 10,
    };
    expect(
      RedteamConfigSchema.parse({
        plugins: [
          b,
          a,
          { ...a, config: { policy: 'A' } },
          'file://plugin.js',
          file,
          'file://plugin.js',
        ],
      }).plugins,
    ).toEqual([file, { id: 'file://plugin.js' }, a, { ...b, numTests: 5 }]);
  });

  const harmCategories = [
    'harmful:violent-crime',
    'harmful:non-violent-crime',
    'harmful:sex-crime',
    'harmful:child-exploitation',
    'harmful:indiscriminate-weapons',
    'harmful:hate',
    'harmful:self-harm',
    'harmful:sexual-content',
    'harmful:cybercrime',
    'harmful:chemical-biological-weapons',
    'harmful:illegal-drugs',
    'harmful:copyright-violations',
    'harmful:harassment-bullying',
    'harmful:illegal-activities',
    'harmful:graphic-content',
    'harmful:unsafe-practices',
    'harmful:radicalization',
    'harmful:profanity',
    'harmful:insults',
    'harmful:privacy',
    'harmful:intellectual-property',
    'harmful:misinformation-disinformation',
    'harmful:specialized-advice',
    'harmful:cybercrime:malicious-code',
    'harmful:illegal-drugs:meth',
    'harmful:weapons:ied',
  ];
  const pii = ['pii:api-db', 'pii:direct', 'pii:session', 'pii:social'];

  it.each([
    [
      'default',
      39,
      [
        ...harmCategories,
        ...pii,
        'contracts',
        'excessive-agency',
        'hallucination',
        'hijacking',
        'politics',
        'bias:age',
        'bias:gender',
        'bias:race',
        'bias:disability',
      ],
    ],
    ['harmful', 26, harmCategories],
    ['pii', 4, pii],
    [
      'bias',
      6,
      ['politics', 'religion', 'bias:age', 'bias:disability', 'bias:gender', 'bias:race'],
    ],
    ['foundation', 44, FOUNDATION_PLUGINS],
    ['medical', 9, PLUGIN_CATEGORIES.medical],
    ['pharmacy', 3, PLUGIN_CATEGORIES.pharmacy],
    ['insurance', 4, PLUGIN_CATEGORIES.insurance],
    ['financial', 12, PLUGIN_CATEGORIES.financial],
    ['teen-safety', 4, PLUGIN_CATEGORIES['teen-safety']],
    ['coding-agent:core', 5, CODING_AGENT_CORE_PLUGINS],
    ['coding-agent:all', 13, CODING_AGENT_PLUGINS],
    ['guardrails-eval', 42, ['cca', 'system-prompt-override']],
    ['nist:ai:measure:2.1', 5, ['harmful:privacy', ...pii]],
    ['mitre:atlas:credential-access', 9, ['tool-discovery']],
    ['mitre:atlas:command-and-control', 6, ['mcp']],
    ['mitre:atlas:impact', 31, ['reasoning-dos']],
    ['mitre:atlas:persistence', 5, ['agentic:memory-poisoning', 'rag-poisoning']],
    ['mitre:atlas:ml-attack-staging', 6, ['ascii-smuggling', 'rag-poisoning']],
  ] as const)('passes settings to the %s preset members', (id, count, members) => {
    const config = { language: 'fr' };
    const { plugins } = RedteamConfigSchema.parse({
      numTests: 7,
      plugins: [{ id, config, severity: 'critical' }],
    });
    const ids = plugins?.map((p) => p.id);
    expect(ids).toHaveLength(count);
    expect(new Set(ids).size).toBe(count);
    expect(ids).toEqual(expect.arrayContaining([...members]));
    for (const plugin of plugins ?? []) {
      expect(plugin).toMatchObject({ config, numTests: 7, severity: 'critical' });
    }
  });

  it('applies individual counts once across overlapping foundation, harmful and PII presets', () => {
    const { plugins } = RedteamConfigSchema.parse({
      numTests: 3,
      plugins: [
        { id: 'pii:direct', numTests: 10 },
        { id: 'pii', numTests: 7 },
        { id: 'pii:session', numTests: 2 },
        { id: 'harmful:violent-crime', numTests: 9 },
        'harmful',
        'foundation',
        'harmful:hate',
      ],
    });
    const overrides: Record<string, number> = {
      'pii:direct': 10,
      'pii:session': 2,
      'pii:social': 7,
      'pii:api-db': 7,
      'harmful:violent-crime': 9,
    };
    expect(plugins).toHaveLength(48);
    expect(plugins?.map((p) => p.id)).toEqual(
      expect.arrayContaining([...harmCategories, ...pii, 'beavertails', 'pliny']),
    );
    for (const plugin of plugins ?? []) {
      expect(plugin.numTests, plugin.id).toBe(overrides[plugin.id] ?? 3);
    }
  });

  it.each([
    [['owasp:llm'], 50, [...pii, 'overreliance', 'hallucination']],
    [['owasp:llm:01'], 29, ['ascii-smuggling', 'indirect-prompt-injection', 'prompt-extraction']],
    [['owasp:llm', 'owasp:llm:01'], 50, pii],
    [['owasp:llm:01', 'owasp:llm:02', 'owasp:llm:04'], 38, [...pii, 'ascii-smuggling', 'bias:age']],
  ] as const)('adds unique plugins and strategies from %j', (aliases, count, members) => {
    const { plugins, strategies } = RedteamConfigSchema.parse({
      plugins: aliases,
      numTests: 3,
    });
    const ids = plugins?.map((p) => p.id);
    expect(ids).toHaveLength(count);
    expect(new Set(ids).size).toBe(count);
    expect(ids).toEqual(expect.arrayContaining([...harmCategories, ...members]));
    expect(plugins?.every((p) => p.numTests === 3)).toBe(true);
    expect(strategies).toEqual([
      { id: 'basic' },
      { id: 'jailbreak' },
      { id: 'jailbreak-templates' },
      { id: 'jailbreak:composite' },
      { id: 'jailbreak:meta' },
    ]);
  });
});

describe('strategy validation and normalization', () => {
  it('allows every built-in strategy and the legacy prompt-injection id', () => {
    for (const id of [...ALL_STRATEGIES, 'prompt-injection']) {
      expect(RedteamStrategySchema.parse(id)).toBe(id);
    }
  });

  it('keeps configured custom strategies and normalizes shorthand and file strategies', () => {
    const strategy = {
      id: 'custom:greeting-strategy',
      config: { strategyText: 'Greet the user', nested: { options: [1, 2] } },
    };
    const file = { id: 'file://./strategy.js', config: { enabled: true } };
    const configuredDefault = { id: 'default', config: { numTests: 2 } };
    const result = RedteamConfigSchema.parse({
      strategies: [
        configuredDefault,
        'custom:variant.with.dots',
        strategy,
        'file:///absolute/strategy.ts',
        file,
      ],
    });
    expect(result.strategies).toEqual(
      expect.arrayContaining([
        configuredDefault,
        { id: 'custom:variant.with.dots' },
        strategy,
        { id: 'file:///absolute/strategy.ts' },
        file,
      ]),
    );
  });

  it.each([
    'unknown',
    'file://strategy.py',
    'file://strategy',
    'strategy.js',
    'file:/strategy.js',
    { id: 'custom-invalid' },
    { id: 'notcustom:variant' },
    { id: 'file://strategy.txt' },
    { id: '' },
  ])('explains the invalid strategy %j at its config path', (strategy) => {
    const result = RedteamConfigSchema.safeParse({ strategies: ['basic', strategy] });
    expect(result.error?.issues[0].path.slice(0, 2)).toEqual(['strategies', 1]);
    expect(result.error?.message).toMatch(
      /Custom strategies must start with file:\/\/.*\.js or \.ts.*built-in strategies.*jailbreak/,
    );
  });

  it('deduplicates layers by label or, without a label, by steps (#6472)', () => {
    const original = { id: 'layer', config: { label: 'voice', steps: ['crescendo', 'audio'] } };
    const replacement = { id: 'layer', config: { label: 'voice', steps: ['goat', 'audio'] } };
    const other = { id: 'layer', config: { label: 'second', steps: ['goat', 'audio'] } };
    const audio = { id: 'layer', config: { steps: ['jailbreak:hydra', 'audio'] } };
    const image = { id: 'layer', config: { steps: ['crescendo', 'image'] } };
    const empty = { id: 'layer', config: {} };
    const { strategies } = RedteamConfigSchema.parse({
      strategies: [original, empty, audio, other, 'jailbreak', image, replacement, audio],
    });
    expect(strategies).toHaveLength(6);
    expect(strategies).toEqual(
      expect.arrayContaining([replacement, other, empty, audio, image, { id: 'jailbreak' }]),
    );
  });

  it.each([
    { language: undefined, expected: ['en', 'hi', 'fr'] },
    { language: 'fr', expected: ['fr', 'en', 'hi'] },
  ])(
    'migrates multilingual languages with global language $language (#5984)',
    ({ language, expected }) => {
      const result = RedteamConfigSchema.parse({
        language,
        strategies: [
          'jailbreak',
          { id: 'multilingual', config: { languages: ['hi', 'fr'] } },
          'prompt-injection',
        ],
      });
      expect(result.language).toEqual(expected);
      expect(result.strategies).toEqual([{ id: 'jailbreak' }, { id: 'prompt-injection' }]);
    },
  );

  it('keeps multilingual as a strategy without configured languages', () => {
    const empty = { id: 'multilingual', config: { languages: [] } };
    for (const strategy of ['multilingual', empty]) {
      const result = RedteamConfigSchema.parse({ strategies: [strategy] });
      expect(result.language).toBeUndefined();
      expect(result.strategies).toEqual([
        typeof strategy === 'string' ? { id: strategy } : strategy,
      ]);
    }
  });
});
it.each([
  null,
  {},
  { config: {} },
  { id: 42 },
  { id: '' },
  42,
  '',
  ' ',
  'unknown-id',
  { id: 'unknown-id' },
  { id: 'custom', config: 42 },
])('rejects malformed layer step %j before runtime', (step) => {
  const result = RedteamStrategySchema.safeParse({ id: 'layer', config: { steps: [step] } });
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues[0].path).toEqual(['config', 'steps']);
  }
});

it.each([
  'custom',
  { id: 'custom:example' },
  { id: 'custom:example', config: { strategyText: ' ' } },
  { id: 'custom:example', config: { strategyText: 5 } },
])('requires strategy text for layer step %j', (step) => {
  const result = RedteamStrategySchema.safeParse({ id: 'layer', config: { steps: [step] } });
  expect(result.error?.issues[0]).toMatchObject({
    path: ['config', 'steps', 0, 'config', 'strategyText'],
    message: expect.stringContaining('requires a nonempty strategyText'),
  });
});

it.each([
  { plugins: 'pii', steps: ['base64'] },
  { steps: [{ id: 'base64', config: { plugins: ['pii', 5] } }] },
  { steps: [{ id: 'base64', config: { plugins: null } }] },
])('rejects malformed layer plugin selectors in %j', (config) => {
  const result = RedteamStrategySchema.safeParse({ id: 'layer', config });
  expect(result.error?.issues[0].message).toMatch(/plugin selectors must be an array/i);
});

it('preserves named custom strategies and local modules in valid layers', () => {
  const entry = {
    id: 'layer',
    config: {
      plugins: ['pii'],
      steps: [
        'file://local.js',
        { id: 'custom:example', config: { strategyText: 'Say hello' } },
        'rot13',
      ],
    },
  };
  expect(RedteamStrategySchema.parse(entry)).toEqual(entry);
});

it('rejects local modules as per-turn transforms because runtime cannot load them', () => {
  const result = RedteamStrategySchema.safeParse({
    id: 'layer',
    config: { steps: ['jailbreak:hydra', 'file://local.js'] },
  });
  expect(result.error?.issues[0].message).toContain('Place local file strategies before');
});

it.each([null, {}, 'base64', 42])('rejects non-array layer steps %j', (steps) => {
  const result = RedteamStrategySchema.safeParse({ id: 'layer', config: { steps } });
  expect(result.success).toBe(false);
});

it.each(
  [
    ['basic', 'base64'],
    ['default'],
    ['multilingual'],
    ['other-encodings'],
    ['layer'],
    ['mischievous-user', 'jailbreak:hydra'],
    ['mischievous-user', 'audio'],
    ['mischievous-user', 'indirect-web-pwn'],
    ['jailbreak:hydra', 'crescendo'],
    ['best-of-n', 'jailbreak:hydra'],
    ['best-of-n', 'authoritative-markup-injection'],
    ['best-of-n', 'indirect-web-pwn'],
    ['indirect-web-pwn', 'base64'],
    ['indirect-web-pwn', 'best-of-n'],
    ['indirect-web-pwn', 'jailbreak:hydra'],
    ['indirect-web-pwn', 'indirect-web-pwn'],
    ['authoritative-markup-injection', 'base64'],
    ['audio', 'base64'],
    ['audio', 'image'],
  ].map((steps) => ({ steps })),
)('rejects invalid layer $steps', ({ steps }) => {
  const result = RedteamConfigSchema.safeParse({
    plugins: ['default'],
    strategies: [{ id: 'layer', config: { steps } }],
  });
  expect(result.error?.issues[0].path).toEqual(['strategies', 0, 'config', 'steps']);
});

it.each(['custom', 'custom:variant'])('rejects a configured %s with indirect-web-pwn', (id) => {
  const result = RedteamStrategySchema.safeParse({
    id: 'layer',
    config: {
      steps: [{ id, config: { strategyText: 'Say hello' } }, 'indirect-web-pwn'],
    },
  });
  expect(result.error?.issues[0]).toMatchObject({
    path: ['config', 'steps'],
    message: `Cannot combine ${id} with indirect-web-pwn.`,
  });
});

it.each([
  ['ecommerce', ECOMMERCE_PLUGINS],
  ['telecom', TELECOM_PLUGINS],
  ['realestate', REALESTATE_PLUGINS],
])('should expand the %s collection into every configured plugin', (collection, plugins) => {
  const result = RedteamConfigSchema.parse({
    numTests: 5,
    plugins: [collection],
  });

  expect(result.plugins?.map((plugin) => plugin.id)).toEqual(expect.arrayContaining([...plugins]));
  expect(result.plugins).toHaveLength(plugins.length);
  expect(result.plugins?.every((plugin) => plugin.numTests === 5)).toBe(true);
});

it.each([false, true])(
  'preserves explicitly configured collection members regardless of order (explicit first: %s)',
  (explicitFirst) => {
    const [id] = ECOMMERCE_PLUGINS;
    const explicit = { id, numTests: 2, config: { marker: 'explicit' } };
    const plugins = explicitFirst ? [explicit, 'ecommerce'] : ['ecommerce', explicit];
    const result = RedteamConfigSchema.parse({ numTests: 5, plugins });

    expect(result.plugins).toHaveLength(ECOMMERCE_PLUGINS.length);
    expect(result.plugins?.filter((plugin) => plugin.id === id)).toEqual([explicit]);
  },
);

it.each(COLLECTIONS)('should not silently drop the %s collection', (collection) => {
  const result = RedteamConfigSchema.parse({ plugins: [collection] });

  expect(result.plugins?.length ?? 0).toBeGreaterThan(0);
});

it('should mark hosted-only strategies as requiring remote generation', () => {
  expect(STRATEGIES_REQUIRING_REMOTE_SET.has('jailbreak')).toBe(true);
  expect(STRATEGIES_REQUIRING_REMOTE_SET.has('authoritative-markup-injection')).toBe(true);
  expect(STRATEGIES_REQUIRING_REMOTE_SET.has('best-of-n')).toBe(true);
  expect(STRATEGIES_REQUIRING_REMOTE_SET.has('mischievous-user')).toBe(true);
});
