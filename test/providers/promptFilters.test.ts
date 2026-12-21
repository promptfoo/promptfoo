import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate as evaluateRuntime } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { evaluate } from '../../src/node/evaluate';
import { testProviderConnectivity } from '../../src/node/testProvider';
import { loadApiProviders } from '../../src/providers/index';
import * as remoteGeneration from '../../src/redteam/remoteGeneration';
import { withCloudProviderResolver } from '../../src/util/cloud';
import { resolveConfigs } from '../../src/util/config/load';
import { fetchWithProxy } from '../../src/util/fetch/index';
import { buildConfiguredProviderMap } from '../../src/util/gradingProvider';
import { sanitizeConfigForOutput } from '../../src/util/sanitizer';
import { ApiProviderSchema } from '../../src/validators/providers';
import { createTempDir, removeTempDir } from '../util/utils';

import type { UnifiedConfig } from '../../src/types/index';

vi.mock('../../src/util/fetch/index');
vi.mock('../../src/telemetry');

afterEach(() => {
  const requests = vi.mocked(fetchWithProxy).mock.calls.length;
  vi.restoreAllMocks();
  vi.resetAllMocks();
  cliState.basePath = '';
  cliState.config = undefined;
  cliState.selectedProviderConfigs = undefined;
  expect(requests).toBe(0);
});

type Providers = NonNullable<UnifiedConfig['providers']>;
type Entry = 'CLI' | 'library';
const cloud = 'promptfoo://provider/00000000-0000-4000-8000-00000000000';
const saved = cloud + '1';
function suite() {
  return { prompts: ['first', 'second'], tests: [{ vars: {} }] };
}
const options = { cache: false, maxConcurrency: 1 };

function file(name: string, contents: string) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const filename = path.join(dir, name);
  writeFileSync(filename, contents);
  return 'file://' + filename;
}
function hook(code: string) {
  const module = file(
    'extension.mjs',
    `export function beforeAll({ suite }) {
      const map = suite.providerPromptMap;
      ${code}
      return { suite };
    }`,
  );
  return [module + ':beforeAll'];
}
async function run(entry: Entry, providers: Providers, code?: string) {
  const input = { ...suite(), providers, extensions: code ? hook(code) : undefined };
  if (entry === 'library') {
    return evaluate({ ...input, writeLatestResults: false }, options);
  }
  const { config, testSuite } = await resolveConfigs({}, input);
  return evaluateRuntime(testSuite, new Eval(config), options);
}
async function results(record: Eval) {
  const summary = await record.toEvaluateSummary();
  expect(summary.stats).toMatchObject({ failures: 0, errors: 0 });
  return summary.results;
}
async function columns(record: Eval) {
  return (await results(record)).map((row) => [
    row.provider.label || row.provider.id,
    row.prompt.label,
  ]);
}

describe.each(['CLI', 'library'] as const)('%s provider selections', (entry) => {
  it('honors in-place hook edits, additions by ID and removed restrictions', async () => {
    const providers = ['splice', 'drop', 'append'].map((label) => ({
      id: 'echo',
      label,
      prompts: ['first'],
    }));
    const record = await run(
      entry,
      providers,
      `
      map.splice.splice(0, 1, 'second');
      delete map.drop;
      map.echo.push('second');
      suite.prompts.push({ raw: 'third', label: 'third' });
    `,
    );
    expect(await columns(record)).toEqual([
      ['splice', 'second'],
      ['drop', 'first'],
      ['drop', 'second'],
      ['drop', 'third'],
      ['append', 'first'],
      ['append', 'second'],
    ]);
    expect(providers.map((p) => p.prompts)).toEqual([['first'], ['first'], ['first']]);
  });

  const key = entry === 'CLI' ? 'echo' : 'shared';
  it('honors a same-content hook replacement by ' + key, async () => {
    const providers = [
      { id: 'echo', label: 'shared', prompts: ['first'] },
      { id: 'echo', label: 'shared', prompts: ['second'] },
    ];
    const record = await run(entry, providers, 'map.' + key + "=['second']");
    expect(await columns(record)).toEqual([
      ['shared', 'second'],
      ['shared', 'second'],
    ]);
    expect(providers.map((p) => p.prompts)).toEqual([['first'], ['second']]);
  });

  it('retains distinct instance filters and accepts new prompts through a serialized hook map', async () => {
    const providers = [
      { id: 'echo', label: 'shared', prompts: ['first'], transform: '"A " + output' },
      { id: 'echo', label: 'shared', transform: '"open " + output' },
      { id: 'echo', label: 'shared', prompts: [], transform: '"disabled " + output' },
      { id: 'echo', label: 'shared', prompts: ['second'], transform: '"B " + output' },
    ];
    const record = await run(
      entry,
      providers,
      `
      suite.providerPromptMap = JSON.parse(JSON.stringify(map));
      suite.prompts.push({ raw: 'new', label: 'new' });
    `,
    );
    expect((await results(record)).map((r) => r.response?.output)).toEqual([
      'A first',
      'open first',
      'open second',
      'open new',
      'B second',
    ]);
  });

  it('keeps saved filters and local overrides independent across equal IDs and labels', async () => {
    const unrestricted = cloud + '2';
    const disabled = cloud + '3';
    const record = await withCloudProviderResolver(
      (id) => {
        if (id.endsWith('2')) {
          return { id: 'echo' };
        }
        if (id.endsWith('3')) {
          return { id: 'echo', label: 'off', prompts: [] };
        }
        return { id: 'echo', label: 'saved', prompts: ['first'] };
      },
      () =>
        run(entry, [
          saved,
          { [saved]: { prompts: ['second'] } },
          saved,
          disabled,
          { [unrestricted]: { prompts: ['second'] } },
          { [unrestricted]: { label: 'earlier', prompts: ['second'] } },
          unrestricted,
          { [unrestricted]: { label: 'override', prompts: ['first'] } },
          { [unrestricted]: { prompts: ['first'] } },
        ]),
    );
    expect(await columns(record)).toEqual([
      ['saved', 'first'],
      ['saved', 'second'],
      ['saved', 'first'],
      ['echo', 'second'],
      ['earlier', 'second'],
      ['echo', 'first'],
      ['echo', 'second'],
      ['override', 'first'],
      ['echo', 'first'],
    ]);
  });
});

it('replays distinct, disabled and unrestricted instances after mutating live selectors', async () => {
  const live = await loadApiProviders([
    { id: 'echo', prompts: ['first'] },
    { id: 'echo' },
    { id: 'echo', prompts: ['second'] },
    { id: 'echo', label: 'disabled', prompts: [] },
  ]);
  expect(ApiProviderSchema.parse(live[3]).prompts).toEqual([]);
  const initial = await evaluate(
    { ...suite(), providers: live, writeLatestResults: false },
    options,
  );
  live[0].prompts!.push('second');
  live[3].prompts!.push('first');
  const config = JSON.parse(JSON.stringify(initial.config));
  const expected = [
    ['echo', 'first'],
    ['echo', 'first'],
    ['echo', 'second'],
    ['echo', 'second'],
  ];
  expect(await columns(initial)).toEqual(expected);
  for (const entry of ['CLI', 'library'] as const) {
    expect(await columns(await run(entry, config.providers))).toEqual(expected);
  }
});

it('resolves a saved target by its cloud path and underlying model ID', async () => {
  const id = 'meta:muse-spark-1.3';
  await withCloudProviderResolver(
    () => ({ id }),
    async () => {
      const { testSuite } = await resolveConfigs(
        {},
        {
          providers: [saved],
          prompts: suite().prompts,
          tests: [{ providers: [saved, id], vars: {} }],
        },
      );
      const graders = buildConfiguredProviderMap(testSuite.providers);
      expect(graders[saved]).toBe(testSuite.providers[0]);
      expect(graders[id]).toBe(graders[saved]);
    },
  );
});

it('replays a loaded cloud target offline without selecting a local provider linked to it', async () => {
  const local = { id: 'echo', label: 'linked', config: { linkedTargetId: saved } };
  const providers = await withCloudProviderResolver(
    () => ({ id: 'meta:muse-spark-1.3', label: 'resolved' }),
    () => loadApiProviders([local, saved]),
  );
  const tests = [{ providers: [saved], providerOutput: 'ok' }];
  const original = await evaluate({
    providers,
    prompts: ['first'],
    tests,
    writeLatestResults: false,
  });
  const replay = await evaluate(JSON.parse(JSON.stringify(original.config)));
  for (const result of [original, replay]) {
    const { results } = await result.toEvaluateSummary();
    expect(results.map((row) => row.provider.label)).toEqual(['resolved']);
  }
});

it('replays a loaded model selected by its source path or its result ID', async () => {
  const id = 'portkey:gpt-4o';
  const providers = await loadApiProviders([id], { env: { PORTKEY_API_KEY: 'first-key' } });
  providers[0].config.temperature = 0.7;
  const tests = [id, 'gpt-4o'].map((ref) => ({
    providers: [ref],
    providerOutput: 'ok',
    options: { provider: providers[0] },
  }));
  const original = await evaluate({
    providers,
    prompts: ['first'],
    tests,
    writeLatestResults: false,
  });
  const saved = JSON.parse(JSON.stringify(original.config));
  expect(JSON.stringify(saved)).not.toContain('first-key');
  const [target] = await loadApiProviders(saved.providers, {
    env: { PORTKEY_API_KEY: 'second-key' },
  });
  expect(target.config).toMatchObject({
    temperature: 0.7,
    headers: { 'x-portkey-api-key': 'second-key' },
  });
  await expect(evaluate(saved)).rejects.toThrow(/redacted provider credential/);
  const replay = await evaluate({ ...saved, env: { PORTKEY_API_KEY: 'second-key' } });
  for (const result of [original, replay]) {
    const { results } = await result.toEvaluateSummary();
    expect(results.map((row) => row.provider.id)).toEqual(['gpt-4o', 'gpt-4o']);
  }
});

it('renders the saved provider label and matches its authored literal selector', async () => {
  const literal = '{{ env.OPENAI_API_BASE_URL }}';
  const definition = {
    id: 'echo',
    label: '{{ env.OPENAI_ORGANIZATION }}',
    prompts: [literal],
    env: { OPENAI_ORGANIZATION: 'saved target', OPENAI_API_BASE_URL: 'first' },
  };
  const record = await withCloudProviderResolver(
    () => definition,
    () =>
      evaluate(
        {
          ...suite(),
          providers: [saved],
          prompts: [literal, 'first'],
          writeLatestResults: false,
        },
        options,
      ),
  );
  expect(await columns(record)).toEqual([['saved target', literal]]);
  expect(definition.prompts).toEqual([literal]);
});

it('loads file selectors and applies differing outer filters to the same provider file', async () => {
  const provider = file(
    'provider.json',
    JSON.stringify({ id: 'echo', label: 'stored', prompts: ['first'] }),
  );
  const record = await run('CLI', [
    provider,
    { id: provider, prompts: ['second'] },
    { id: provider, prompts: [] },
  ]);
  expect(await columns(record)).toEqual([
    ['stored', 'first'],
    ['stored', 'second'],
  ]);
});

it('adds a generated prompt after CLI loading without restricting an open provider', async () => {
  const { config, testSuite } = await resolveConfigs({}, { ...suite(), providers: ['echo'] });
  testSuite.prompts.push({ raw: 'generated', label: 'generated' });
  const record = await evaluateRuntime(testSuite, new Eval(config), options);
  expect(await columns(record)).toEqual([
    ['echo', 'first'],
    ['echo', 'second'],
    ['echo', 'generated'],
  ]);
});

it('keeps seeded filters local on repeated runs and honors an explicit mutable map', async () => {
  const providers = await loadApiProviders([
    { id: 'echo', label: 'shared', prompts: ['first'] },
    { id: 'echo', label: 'shared', prompts: ['second'] },
  ]);
  const testSuite = {
    providers,
    prompts: suite().prompts.map((raw) => ({ raw, label: raw })),
    tests: [{ vars: {} }],
    extensions: hook(''),
  };
  for (const _ of [1, 2]) {
    const record = await evaluateRuntime(testSuite, new Eval({}), options);
    expect(await columns(record)).toEqual([
      ['shared', 'first'],
      ['shared', 'second'],
    ]);
    expect(testSuite).not.toHaveProperty('providerPromptMap');
  }
  const map = { shared: ['first'] };
  const explicit = {
    ...testSuite,
    providerPromptMap: map,
    extensions: hook("map.shared.splice(0,1,'second')"),
  };
  const record = await evaluateRuntime(explicit, new Eval({}), options);
  expect(await columns(record)).toEqual([
    ['shared', 'second'],
    ['shared', 'second'],
  ]);
  expect(map.shared).toEqual(['second']);
  expect(providers.map((p) => p.prompts)).toEqual([['first'], ['second']]);
});

it('snapshots live nested references for replay and strips their selectors from the shared projection', async () => {
  const settings = { transform: 'output', delay: 0, inputs: { query: 'A short question' } };
  const selectors = { restricted: ['nested selector'], disabled: [], open: undefined };
  const live = await loadApiProviders(
    Object.entries(selectors).map(([label, prompts]) => ({
      id: 'echo',
      label,
      prompts: prompts?.slice(),
      ...settings,
    })),
  );
  const [restricted, disabled, open] = live;
  for (const provider of live) {
    provider.toJSON = () => ({ id: 'echo' });
  }
  const map = {
    text: restricted,
    embedding: disabled,
    classification: open,
    moderation: restricted,
  };
  const inline = { id: 'echo', config: { applicationSetting: 'keep' }, prompts: [] };
  const application = { prompts: ['application setting'] };
  const mixed = { text: restricted, embedding: 'echo', classification: inline, application };
  type Grader = typeof open | typeof map;
  function caseFor(target: typeof open, grader: Grader, top = grader, nested = grader) {
    const assertion = (provider: Grader) => ({ type: 'equals' as const, value: 'first', provider });
    return {
      provider: target,
      options: { provider: grader },
      assert: [assertion(top), { type: 'assert-set' as const, assert: [assertion(nested)] }],
    };
  }
  const direct = caseFor(restricted, disabled, open, restricted);
  const mapped = caseFor(disabled, map);
  const record = await evaluate(
    {
      providers: ['echo'],
      prompts: ['first'],
      defaultTest: direct,
      tests: [mapped],
      scenarios: [
        { config: [mapped], tests: [direct] },
        { config: [direct], tests: [{ options: { provider: mixed } }] },
      ],
      writeLatestResults: false,
    },
    options,
  );
  expect((await results(record)).length).toBeGreaterThan(0);
  for (const provider of live) {
    provider.prompts?.push('late selector');
    provider.inputs = { query: 'late input' };
  }
  const saved = JSON.parse(JSON.stringify(record.config));
  const stripped = sanitizeConfigForOutput(saved, { shouldStripPromptText: true });
  for (const config of [stripped, saved]) {
    function check(ref: { prompts?: string[] }, label: keyof typeof selectors) {
      expect(ref).toMatchObject({ id: 'echo', label, ...settings });
      expect(ref.prompts).toEqual(config === saved ? selectors[label] : undefined);
    }
    for (const test of [
      config.defaultTest,
      config.scenarios[0].tests[0],
      config.scenarios[1].config[0],
    ]) {
      check(test.provider, 'restricted');
      check(test.options.provider, 'disabled');
      check(test.assert[0].provider, 'open');
      check(test.assert[1].assert[0].provider, 'restricted');
    }
    for (const test of [config.tests[0], config.scenarios[0].config[0]]) {
      check(test.provider, 'disabled');
      for (const ref of [
        test.options.provider,
        test.assert[0].provider,
        test.assert[1].assert[0].provider,
      ]) {
        check(ref.text, 'restricted');
        check(ref.embedding, 'disabled');
        check(ref.classification, 'open');
        check(ref.moderation, 'restricted');
      }
    }
    const savedMixed = config.scenarios[1].tests[0].options.provider;
    check(savedMixed.text, 'restricted');
    expect(savedMixed.embedding).toBe('echo');
    expect(savedMixed.application).toEqual(application);
    expect(savedMixed.classification).toEqual(
      config === saved ? inline : { id: 'echo', config: { applicationSetting: 'keep' } },
    );
    const slots = config.tests[0].options.provider;
    const loaded = await loadApiProviders([slots.text, slots.embedding, slots.classification]);
    expect(loaded.map((provider) => provider.prompts)).toEqual(
      config === saved ? Object.values(selectors) : [undefined, undefined, undefined],
    );
    expect(loaded[0]).toMatchObject(settings);
  }
  expect(direct.provider).toBe(restricted);
  expect(mapped.options.provider).toBe(map);
  expect(mixed.text).toBe(restricted);
});

it.each([
  { label: undefined, allowed: ['first'] },
  { label: 'labeled', allowed: [] as string[] },
])(
  'probes connectivity once with selectors $allowed and preserves the normal filter',
  async ({ label, allowed }) => {
    vi.spyOn(remoteGeneration, 'neverGenerateRemote').mockReturnValue(true);
    const [provider] = await loadApiProviders([{ id: 'echo', label, prompts: allowed.slice() }]);
    const selectors = provider.prompts;
    const call = vi.spyOn(provider, 'callApi');
    const result = await testProviderConnectivity({ provider, prompt: 'diagnostic' });
    expect(result).toMatchObject({ success: true, providerResponse: { output: 'diagnostic' } });
    expect(call).toHaveBeenCalledOnce();
    expect(provider.prompts).toBe(selectors);
    expect(provider.prompts).toEqual(allowed);
  },
);
