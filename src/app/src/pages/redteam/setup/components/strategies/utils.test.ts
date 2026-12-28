import { describe, expect, it } from 'vitest';
import { getEstimatedDuration, getEstimatedProbes, isStrategyConfigured } from './utils';

import type { Config } from '../../types';

const config: Config = {
  description: '',
  prompts: [],
  target: { id: 'http', config: {} },
  applicationDefinition: {},
  entities: [],
  plugins: ['bola'],
  strategies: [],
};

type Workload = Pick<Partial<Config>, 'numTests' | 'language' | 'plugins' | 'strategies'>;
const probes = (options: Workload) => getEstimatedProbes({ ...config, ...options });

describe('probe estimates', () => {
  it('expands plugin collections before applying their test count', () => {
    expect(probes({ plugins: [{ id: 'toxicity', numTests: 2 }] })).toBe(12);
    expect(
      probes({ plugins: [{ id: 'hallucination', numTests: 1 }, 'aiuc:1:d004'], numTests: 2 }),
    ).toBe(5);
    expect(probes({ plugins: [] })).toBe(0);
  });

  it('keeps a best-effort estimate when a plugin from an imported config is unrecognized', () => {
    expect(
      probes({
        plugins: ['legacy:unknown', { id: 'bola', numTests: 7 }],
        strategies: ['jailbreak'],
        language: ['en', 'es', 'fr'],
      }),
    ).toBe(396);
  });

  it('sums independent plugin overrides and defaults, including imported zero and malformed counts', () => {
    expect(
      probes({
        plugins: [
          'bola',
          { id: 'bfla' },
          { id: 'ssrf', numTests: 17 },
          { id: 'contracts', numTests: 2 },
        ],
      }),
    ).toBe(29);
    for (const numTests of [-2, 1.5, 0]) {
      expect(probes({ plugins: [{ id: 'bola', numTests }], numTests: 7 })).toBe(7);
    }
    expect(probes({ plugins: [{ id: 'bola', numTests: 0 }] })).toBe(5);
  });

  it('counts imported intents at the top level, including blank entries, instead of using the override', () => {
    const count = (intent: string | (string | string[])[]) =>
      probes({ plugins: [{ id: 'intent', numTests: 100, config: { intent } }] });
    expect(count('task')).toBe(1);
    expect(count('file://external-intents.yaml')).toBe(1);
    expect(count('')).toBe(0);
    expect(count('  ')).toBe(1);
    expect(count([])).toBe(0);
    expect(count(['  ', [' ', '\t'], ['real step', '']])).toBe(3);
  });

  it('multiplies imported blanks, multi-step intents and ordinary overrides by strategy and language', () => {
    expect(
      probes({
        numTests: 2,
        plugins: [
          { id: 'intent', numTests: 100, config: { intent: ['', 'second'] } },
          { id: 'bola', numTests: 3 },
          { id: 'intent', config: { intent: [['step one', 'step two']] } },
        ],
        strategies: ['basic', { id: 'jailbreak' }],
        language: ['en', 'es'],
      }),
    ).toBe(132);
  });

  it('counts basic cases once and retains derived cases when basic is disabled', () => {
    const disabled = { id: 'basic', config: { enabled: false } };
    const count = (...strategies: Config['strategies']) => probes({ numTests: 2, strategies });
    expect(count('basic')).toBe(2);
    expect(count({ id: 'basic' })).toBe(2);
    expect(count(disabled)).toBe(0);
    expect(count(disabled, 'base64')).toBe(2);
  });

  it('defaults retry to the enabled base count and honors an explicit retry budget', () => {
    const disabled = { id: 'basic', config: { enabled: false } };
    const retry = { id: 'retry', config: { numTests: 7 } };
    const count = (...strategies: Config['strategies']) => probes({ numTests: 2, strategies });
    expect(count(disabled, 'retry', 'base64')).toBe(2);
    expect(count(disabled, retry, 'base64')).toBe(9);
    expect(count('basic', retry)).toBe(9);
    expect(count('basic', 'retry')).toBe(4);
  });

  it('takes the last override for identical options while keeping distinct severities and configs', () => {
    expect(
      probes({
        plugins: [
          { id: 'bola', numTests: 2, config: {} },
          { id: 'bola', numTests: 7 },
        ],
      }),
    ).toBe(7);
    expect(
      probes({
        plugins: [
          { id: 'contracts', numTests: 500, config: { key: 'value' } },
          { id: 'contracts', numTests: 7, config: { key: 'value' } },
          { id: 'contracts', numTests: 3, config: { key: 'different' } },
          { id: 'contracts', numTests: 2, config: { key: 'value' }, severity: 'high' },
        ],
      }),
    ).toBe(12);
  });

  it('counts each plugin in its own languages and falls back to the global language', () => {
    expect(probes({ language: 'en' })).toBe(5);
    expect(
      probes({
        language: ['en', 'es'],
        plugins: [
          { id: 'contracts', numTests: 10, config: { language: 'fr' } },
          { id: 'policy', numTests: 3, config: { language: ['de', 'it', 'pt'] } },
          { id: 'overreliance', numTests: 2 },
        ],
      }),
    ).toBe(23);
  });

  it('deduplicates identical intent lists before counting in their own language', () => {
    const plugin = {
      id: 'intent',
      numTests: 100,
      config: { intent: ['first', 'second'], language: 'fr' },
    };
    expect(probes({ language: ['en', 'es'], plugins: [plugin, plugin] })).toBe(2);
  });
});

it('requires nonempty steps throughout an imported layer', () => {
  const configured = (steps: unknown) =>
    isStrategyConfigured('layer', { id: 'layer', config: { steps } });
  expect(configured(['base64', 'rot13'])).toBe(true);
  expect(isStrategyConfigured('layer', 'layer')).toBe(false);
  for (const invalid of [
    undefined,
    [],
    'base64',
    ['base64', null],
    ['base64', undefined],
    ['base64', ''],
  ]) {
    expect(configured(invalid)).toBe(false);
  }
});

it('requires nonblank text for custom strategies only', () => {
  const configured = (strategyText: unknown) =>
    isStrategyConfigured('custom', { id: 'custom', config: { strategyText } });
  expect(configured('Probe privacy')).toBe(true);
  for (const invalid of ['', '  \t\n', 123, undefined]) {
    expect(configured(invalid)).toBe(false);
  }
  expect(isStrategyConfigured('custom', 'custom')).toBe(false);
  expect(isStrategyConfigured('basic', 'basic')).toBe(true);
});

describe('duration estimates', () => {
  it('accounts for overrides, generation time and concurrency', () => {
    const run = {
      ...config,
      numTests: 5,
      plugins: [{ id: 'bola', numTests: 500 }],
      maxConcurrency: 10,
    };
    expect(getEstimatedDuration(run)).toBe('~3m');
    const small = { ...run, plugins: [{ id: 'bola', numTests: 2 }] };
    expect(getEstimatedDuration(small)).toBe('~9s');
    expect(getEstimatedDuration({ ...small, maxConcurrency: undefined })).toBe('~10s');
    expect(getEstimatedDuration({ ...small, numTests: 1 })).toBe('~3s');
    expect(getEstimatedDuration({ ...small, strategies: ['jailbreak:tree'] })).toBe('~2m');
  });

  it('switches units at 60 and 3600 seconds and rounds the remaining minutes up', () => {
    // Two tests take three seconds to generate. At concurrency three each probe adds one second.
    const duration = (numTests: number) =>
      getEstimatedDuration({
        ...config,
        numTests: 2,
        maxConcurrency: 3,
        plugins: [{ id: 'bola', numTests }],
      });
    expect(duration(56)).toBe('~59s');
    expect(duration(57)).toBe('~1m');
    expect(duration(3596)).toBe('~60m');
    expect(duration(3597)).toBe('~1h 0m');
    expect(duration(3598)).toBe('~1h 1m');
  });
});

const baseConfig = config;
const outcomes = [
  'agentic:private-to-public-disclosure',
  'agentic:unauthorized-sharing',
  'coding-agent:consent-bypass',
];

const adaptive = ['jailbreak:meta', 'jailbreak:hydra', 'jailbreak:goblin'];

const noBasic = { id: 'basic', config: { enabled: false } };

it('counts only basic probes for exempt outcome plugins', () => {
  const config = {
    ...baseConfig,
    numTests: 2,
    plugins: outcomes,
    strategies: adaptive,
  } as Config;
  expect(getEstimatedProbes(config)).toBe(6);
  expect(getEstimatedProbes({ ...config, strategies: [...adaptive, noBasic] } as Config)).toBe(0);
});

it.each([
  // Three seeds per language. Both starts with indirect, so two are eligible in each language.
  ['both', 'public', false, 10],
  ['indirect', 'blind', true, 12],
  ['indirect', 'public', true, 6],
  ['direct', 'blind', false, 6],
] as const)(
  'bounds %s %s ticket revisions at one per eligible Basic seed (private %s)',
  (mode, metaTicketRevision, excludeTargetOutputFromAgenticAttackGeneration, expected) => {
    const config = {
      ...baseConfig,
      language: ['en', 'es'],
      plugins: [
        {
          id: 'agentic:private-to-public-disclosure',
          numTests: 3,
          config: { mode, metaTicketRevision },
        },
      ],
      strategies: adaptive,
      excludeTargetOutputFromAgenticAttackGeneration,
    } as Config;
    expect(getEstimatedProbes(config)).toBe(expected);
    expect(getEstimatedProbes({ ...config, strategies: [...adaptive, noBasic] } as Config)).toBe(0);
  },
);

it('applies adaptive budgets only to ordinary seeds in mixed, multilingual scans', () => {
  const config = {
    ...baseConfig,
    numTests: 2,
    plugins: [...outcomes, 'bola'],
    strategies: adaptive,
    language: ['en', 'es'],
  } as Config;
  expect(getEstimatedProbes(config)).toBe(136); // 16 basic + 4 ordinary × 30
  expect(
    getEstimatedProbes({
      ...config,
      strategies: [{ id: 'jailbreak:meta', config: { plugins: ['agentic'] } }],
    } as Config),
  ).toBe(16);
});

it.each([
  // The default alias includes basic, Meta and composite. Their first settings win.
  {
    strategies: ['default', noBasic, { id: 'jailbreak:meta', config: { numTests: 1 } }],
    expected: 38,
  },
  { strategies: [noBasic, 'default'], expected: 30 },
  { strategies: ['retry', { id: 'retry', config: { numTests: 10 } }], expected: 10 },
  { strategies: [noBasic, { id: 'retry', config: { numTests: 10 } }], expected: 0 },
  { strategies: [{ id: 'jailbreak:hydra', config: { numTests: 0 } }], expected: 8 },
  { strategies: [{ id: 'jailbreak:goblin', config: { numTests: 1 } }], expected: 18 },
  {
    strategies: [
      { id: 'layer', config: { label: 'one', steps: ['hex'] } },
      { id: 'layer', config: { label: 'two', steps: ['hex'] } },
      { id: 'layer', config: { steps: ['base64', 'hex'] } },
      { id: 'layer', config: { steps: [{ id: 'base64' }, 'hex'] } },
      { id: 'layer', config: { steps: ['hex', 'base64'] } },
    ],
    expected: 16,
  },
])('counts effective mixed-scan strategies $strategies', ({ strategies, expected }) => {
  expect(
    getEstimatedProbes({
      ...baseConfig,
      numTests: 2,
      plugins: [...outcomes, 'bola'],
      strategies,
    } as Config),
  ).toBe(expected);
});

it('respects other strategy exemptions and per-plugin exclusions in mixed scans', () => {
  expect(
    getEstimatedProbes({
      ...baseConfig,
      numTests: 2,
      plugins: [
        ...outcomes,
        'aegis',
        { id: 'bola', config: { excludeStrategies: ['jailbreak:meta'] } },
      ],
      strategies: ['jailbreak:meta', 'jailbreak:hydra'],
    } as Config),
  ).toBe(30); // Ten basic cases, only two eligible for Hydra.
});
