import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { CloudConfig, cloudConfig } from '../../src/globalConfig/cloud';
import { readGlobalConfig } from '../../src/globalConfig/globalConfig';
import { winstonLogger } from '../../src/logger';
import { loadApiProvider } from '../../src/providers/index';
import { UnifiedConfigSchema } from '../../src/types/index';
import {
  ConfigPermissionError,
  canCreateTargets,
  checkCloudPermissions,
  getConfigFromCloud,
  getEvalConfigFromCloud,
  getOrgContext,
  getPluginSeverityOverridesFromCloud,
  getPoliciesFromCloud,
  getProviderFromCloud,
  getUserTeams,
  makeRequest,
  resolveTeamId,
  validateLinkedTargetId,
  withCloudProviderResolver,
} from '../../src/util/cloud';
import * as transport from '../../src/util/fetch/index';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { __clearFeatureCache } from '../../src/util/server';
import { createChatCompletion } from '../factories/literalFixtures';
import { mockHttp } from '../providers/mockHttp';
import { withoutCache } from '../providers/openai/shared';

const http = mockHttp('PROMPTFOO_API_KEY');
aroundEach((run) => withFetchRetryContext(0, run));
const base = 'https://reports.example/prefix/api/v1/';
const providerId = '12345678-1234-4234-8234-123456789abc';
const providerUrl = 'promptfoo://provider/' + providerId;
function reply(body: unknown, status = 200) {
  http.mockResolvedValueOnce(Response.json(body, { status }));
}
function sent(index = 0) {
  return http.mock.calls[index][0];
}
function unavailable() {
  http.mockResolvedValueOnce(
    new Response('Unavailable', { status: 503, statusText: 'Service Unavailable' }),
  );
}

beforeEach(() => {
  cloudConfig.delete();
  cloudConfig.setApiHost('https://reports.example/prefix/');
  cloudConfig.setApiKey('token');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('makeRequest', () => {
  it('should omit credential-bearing error and cause details from failure logs', async () => {
    cloudConfig.setApiHost('https://test-user:test-password@example.com');
    const cause = new Error('Authorization: Bearer test-cause-credential');
    const error = new Error(
      'request to https://test-user:test-password@example.com failed: api_key=test-error-credential',
      { cause },
    );
    http.mockRejectedValue(error);
    const logError = vi.spyOn(winstonLogger, 'error').mockImplementation(() => winstonLogger);

    await expect(makeRequest('test/path?api_key=test-query-credential', 'GET')).rejects.toBe(error);
    expect(error.cause).toBe(cause);
    const output = JSON.stringify(logError.mock.calls);
    expect(output).toContain('[Cloud] Failed to make request');
    expect(output).toContain('example.com/api/v1/test/path');
    expect(output).not.toContain('test-user');
    expect(output).not.toContain('test-password');
    expect(output).not.toContain('test-query-credential');
    expect(output).not.toContain('test-error-credential');
    expect(output).not.toContain('test-cause-credential');
  });

  it('keeps a successful response readable and joins paths at the saved prefix', async () => {
    reply({ answer: 'ok' }, 201);
    const body = { nested: [{ text: 'こんにちは', enabled: false }] };
    const response = await makeRequest('/records', 'PATCH', body);
    const request = sent();
    expect(request.url).toBe(base + 'records');
    expect(request.method).toBe('PATCH');
    expect(request.headers.get('authorization')).toBe('Bearer token');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.json()).toEqual(body);
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ answer: 'ok' });
  });

  it('sends JSON primitive bodies before and after signing in with a custom header', async () => {
    cloudConfig.delete();
    reply({});
    await makeRequest('', 'POST', null);
    expect(sent().url).toBe('https://api.promptfoo.app/api/v1/');
    expect(sent().headers.has('authorization')).toBe(false);
    expect(await sent().text()).toBe('null');
    cloudConfig.setApiKey('rotated');
    cloudConfig.setAuthHeaderName('X-Auth');
    reply({});
    await makeRequest('policies', 'POST', 'text');
    expect(await sent(1).text()).toBe('"text"');
    expect(sent(1).headers.get('X-Auth')).toBe('Bearer rotated');
    expect(sent(1).headers.has('authorization')).toBe(false);
  });

  it.each([null, undefined, 'network unavailable'])(
    'preserves a non-Error failure of %s',
    async (error) => {
      vi.spyOn(transport, 'fetchWithProxy').mockRejectedValueOnce(error);
      await expect(makeRequest('records', 'GET')).rejects.toBe(error);
    },
  );
});

it.each([
  ['provider', () => getProviderFromCloud('saved')],
  ['redteam config', () => getConfigFromCloud('saved')],
  ['eval config', () => getEvalConfigFromCloud('saved')],
  ['severity override', () => getPluginSeverityOverridesFromCloud('saved')],
  ['policies', () => getPoliciesFromCloud(['p'], 'team')],
] as const)('requires a login before fetching a %s', async (_name, read) => {
  cloudConfig.delete();
  await expect(read()).rejects.toThrow('promptfoo auth login');
  expect(http).not.toHaveBeenCalled();
});

describe('getProviderFromCloud', () => {
  aroundEach(withoutCache);

  const settings = {
    AZURE_AI_PROJECT_URL: 'https://project.example.invalid',
    SNOWFLAKE_ACCOUNT_IDENTIFIER: 'provider-account',
    GOOGLE_APPLICATION_CREDENTIALS: '/fixture/credentials.json',
    PROMPTFOO_TRACING_ENABLED: 'false',
    PROMPTFOO_MAX_CONCURRENCY: '3',
    OPENAI_API_KEY: 'fixture-openai-token',
    PROMPTFOO_PYTHON: 'python3',
    PROMPTFOO_PYTHON_WORKERS: '2',
    GOOGLE_CLOUD_PROJECT: 'fixture-project',
    GOOGLE_CLOUD_LOCATION: 'us-central1',
  };

  it('loads the requested target, retaining supported overrides from the HTTP config', async () => {
    const env = {
      ...settings,
      OPENAI_API_BASE_URL: 'https://api.example/v1',
      ANTHROPIC_CUSTOM_HEADERS: '',
      ANTHROPIC_TEMPERATURE: '0',
      AWS_ACCESS_KEY_ID: 'access-key',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-api-key',
      AWS_BEDROCK_REGION: 'us-east-2',
      AWS_PROFILE: 'bedrock-profile',
      AWS_SECRET_ACCESS_KEY: 'secret-key',
      AWS_SESSION_TOKEN: 'session-token',
      CEREBRAS_API_KEY: 'fixture-cerebras-token',
      DASHSCOPE_API_KEY: 'fixture-dashscope-token',
      DEEPSEEK_API_KEY: 'fixture-deepseek-token',
      F5_API_KEY: 'fixture-f5-token',
      LITELLM_API_KEY: 'fixture-litellm-token',
      LLAMA_API_KEY: 'fixture-llama-token',
      LOCALAI_TEMPERATURE: '0',
      PERPLEXITY_API_KEY: 'fixture-perplexity-token',
      QWAK_TOKEN: 'fixture-qwak-token',
      TOGETHER_API_KEY: 'fixture-together-token',
      TRUEFOUNDRY_API_KEY: 'fixture-truefoundry-token',
    };
    reply({
      config: { id: 'echo', label: 'Target', env: { ...env, CUSTOM_TARGET_URL: 'custom' } },
    });
    expect(await getProviderFromCloud('saved')).toEqual({ id: 'echo', label: 'Target', env });
    expect(sent().url).toBe(base + 'providers/saved');
    expect(sent().method).toBe('GET');
  });

  it.each(Object.entries(settings))(
    'loads a standalone %s or empty mask and rejects a number',
    async (key, setting) => {
      for (const value of [setting, '']) {
        const config = { id: 'echo', env: { [key]: value } };
        reply({ config });
        expect(await getProviderFromCloud('saved')).toEqual(config);
      }

      reply({ config: { id: 'echo', env: { [key]: 123 } } });
      await expect(getProviderFromCloud('saved')).rejects.toThrow(
        'Failed to fetch provider from cloud: saved.',
      );
    },
  );

  it.each([
    ['HTTP failure', { config: { id: 'echo' } }, 404],
    ['missing provider ID', { config: { label: 'Target' } }, 200],
  ] as const)('rejects the %s with the requested ID', async (_reason, body, status) => {
    reply(body, status);
    await expect(getProviderFromCloud('saved')).rejects.toThrow(
      'Failed to fetch provider from cloud: saved',
    );
  });

  async function invoke(config: unknown, response: unknown) {
    reply({ config });
    const provider = await loadApiProvider(providerUrl);
    reply(response);
    expect((await provider.callApi('fixture')).output).toBe('fixture');
    return http.mock.lastCall![0];
  }

  it.each(['PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', 'PROMPTFOO_DISABLE_TEMPLATING'])(
    'uses the saved %s when preparing the Hugging Face credential',
    async (flag) => {
      vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', undefined);
      vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', undefined);
      vi.stubEnv('PROMPTFOO_SELF_HOSTED', undefined);
      vi.stubEnv('FIXTURE_MARKER', 'shell-fixture');
      const apiKey = '{{env.FIXTURE_MARKER}}';
      for (const disabled of [true, false]) {
        const config = {
          id: 'huggingface:chat:fixture-model',
          config: { apiKey },
          env: { [flag]: String(disabled) },
        };
        const req = await invoke(config, createChatCompletion('fixture'));
        expect(req.headers.get('authorization')).toBe(
          'Bearer ' + (disabled ? apiKey : 'shell-fixture'),
        );
      }
    },
  );

  it.each([
    ['0.42', 0.42],
    ['0', 0],
    ['', 0],
  ] as const)(
    'sends saved temperature %j over the scoped default',
    async (temperature, expected) => {
      const config = {
        id: 'anthropic:messages:claude-sonnet-4-6',
        config: { apiKey: 'fixture' },
        env: { ANTHROPIC_TEMPERATURE: temperature },
      };
      const response = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'fixture' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const req = await cliState.withEnv({ ANTHROPIC_TEMPERATURE: '0.9' }, () =>
        invoke(config, response),
      );
      expect(await req.json()).toMatchObject({ model: 'claude-sonnet-4-6', temperature: expected });
    },
  );
});

describe('withCloudProviderResolver', () => {
  const read = () => getProviderFromCloud('saved');

  it('still validates built-in environment values from the resolver', async () => {
    const resolver = vi.fn().mockResolvedValue({ id: 'echo', env: { OPENAI_API_KEY: 42 } });
    await expect(withCloudProviderResolver(resolver, read)).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
  });

  it('restores the enclosing resolver after nested success and failure', async () => {
    const env = Object.freeze({ CUSTOM_TARGET_URL: 'saved', OPENAI_API_BASE_URL: 'built-in' });
    const outer = async (id: string) => ({ id: 'echo', env, config: { prefix: id } });
    const inner = () => ({ id: 'echo', label: 'inner' });
    const error = new Error('prepared provider unavailable');
    expect(withCloudProviderResolver(outer, () => 7)).toBe(7);
    await withCloudProviderResolver(outer, async () => {
      await expect(withCloudProviderResolver(inner, read)).resolves.toEqual(inner());
      await expect(read()).resolves.toEqual(await outer('saved'));
      await expect(withCloudProviderResolver(() => Promise.reject(error), read)).rejects.toBe(
        error,
      );
      cloudConfig.delete();
      await expect(read()).resolves.toEqual(await outer('saved'));
    });
    await expect(read()).rejects.toThrow('Cloud config is not enabled');
    expect(http).not.toHaveBeenCalled();
  });
});

describe('saved configs', () => {
  it.each([
    [undefined, ''],
    ['target', '?providerId=target'],
  ] as const)('requests unified redteam configuration with target %s', async (id, query) => {
    const body = { prompts: ['Hi'], providers: ['echo'], tests: [{ vars: { name: 'user' } }] };
    reply(body);
    expect(await getConfigFromCloud('cfg', id)).toEqual(body);
    expect(sent().url).toBe(base + 'redteam/configs/cfg/unified' + query);
    expect(sent().method).toBe('GET');
  });
  it('rejects HTTP errors even with valid config data', async () => {
    reply({ prompts: ['Hi'] }, 404);
    await expect(getConfigFromCloud('cfg')).rejects.toThrow(
      'Failed to fetch config from cloud: cfg',
    );
    unavailable();
    await expect(getEvalConfigFromCloud('cfg')).rejects.toThrow(
      'Failed to fetch config from cloud: Service Unavailable',
    );
  });

  it('preserves the complete serialized eval config envelope', async () => {
    const preserved = {
      tests: [{ prompts: ['Greeting Prompt'], vars: { name: 'World' } }],
      evaluateOptions: { delay: 100, repeat: 2 },
      commandLineOptions: { maxConcurrency: 2 },
      env: { CUSTOM_ENV: 'value' },
      scenarios: [],
      extensions: ['file://extension.js'],
      sharing: false,
    };
    reply({
      id: 'config-id',
      name: 'Imported Cloud Eval',
      teamId: 'team-id',
      config: {
        targets: [
          { [providerId]: { label: 'Cloud target map' } },
          { id: providerId, label: 'Cloud target options' },
        ],
        prompts: [{ id: 'prompt-1', label: 'Greeting Prompt', content: 'Hello {{name}}' }],
        ...preserved,
        metadata: { source: 'yaml-import' },
      },
    });
    const result = await getEvalConfigFromCloud('eval-config-id');

    expect(result).toMatchObject({
      description: 'Imported Cloud Eval',
      providers: [
        { [providerUrl]: { label: 'Cloud target map' } },
        { id: providerUrl, label: 'Cloud target options' },
      ],
      prompts: [{ id: 'prompt-1', label: 'Greeting Prompt', raw: 'Hello {{name}}' }],
      ...preserved,
      metadata: { source: 'yaml-import', teamId: 'team-id', configId: 'config-id' },
    });
    expect(result.targets).toBeUndefined();
    expect(result.commandLineOptions?.delay).toBeUndefined();
  });

  it('fetches a saved eval and normalizes its nested legacy config', async () => {
    const raw = 'Hello {{name}}';
    const tests = [{ vars: { name: 'World' } }];
    reply({
      config: {
        id: 'saved',
        name: 'Greeting',
        config: { providerIds: [providerId], prompts: [{ content: raw }], testCases: tests },
      },
    });
    expect(await getEvalConfigFromCloud('saved')).toEqual({
      description: 'Greeting',
      metadata: { configId: 'saved' },
      providers: [providerUrl],
      prompts: [{ raw, label: raw }],
      tests,
    });
    expect(sent()).toMatchObject({ method: 'GET', url: base + 'eval/configs/saved' });
  });

  it('normalizes a flat config with a scalar provider and external sources', async () => {
    const options = { delay: 100, maxConcurrency: 2, verbose: true };
    reply({
      providerIds: ['stale'],
      testCases: [{ vars: { value: 'stale' } }],
      description: 'Flat',
      providers: providerId,
      prompts: 'file://prompt.txt',
      tests: 'file://tests.yml',
      ...options,
    });
    expect(await getEvalConfigFromCloud('cfg')).toEqual({
      description: 'Flat',
      providers: [providerUrl],
      prompts: 'file://prompt.txt',
      tests: 'file://tests.yml',
      commandLineOptions: options,
    });
  });

  it('defaults missing tests and providers for CLI overrides and retains object prompts', async () => {
    const prompt = { id: 'p-1', label: 'Greeting' };
    reply({ config: { name: 'Cloud Eval Name', prompts: [prompt] } });
    expect(await getEvalConfigFromCloud('cfg')).toMatchObject({
      description: 'Cloud Eval Name',
      tests: [],
      providers: [],
      prompts: [prompt],
    });
  });

  it('resolves UUID targets in a flat config and rejects ambiguous provider lists', async () => {
    reply({ targets: [providerId], prompts: ['Hi'] });
    const config = await getEvalConfigFromCloud('cfg');
    expect(config.providers).toEqual([providerUrl]);
    expect(config.prompts).toEqual(['Hi']);
    expect(config.targets).toBeUndefined();
    reply({ config: { targets: ['echo'], providers: ['echo'], prompts: ['Hi'] } });
    await expect(getEvalConfigFromCloud('cfg')).rejects.toThrow(
      "Exactly one of 'targets' or 'providers'",
    );
  });

  it.each([
    { prompts: 42, tests: [] },
    { prompts: ['Hi'], tests: 42 },
  ])('rejects malformed sources %j', async (invalid) => {
    reply({ config: { providers: ['echo'], ...invalid } });
    await expect(getEvalConfigFromCloud('cfg')).rejects.toThrow();
  });
});

describe('plugin severity overrides', () => {
  it('follows the target override reference and indexes member severities', async () => {
    reply({ pluginSeverityOverrideId: 'rule' });
    reply({
      id: 'rule',
      members: [
        { pluginId: 'a', severity: 'HIGH', extra: true },
        { pluginId: 'b', severity: 'LOW' },
      ],
    });
    expect(await getPluginSeverityOverridesFromCloud('saved')).toEqual({
      id: 'rule',
      severities: { a: 'HIGH', b: 'LOW' },
    });
    expect(sent().url).toBe(base + 'providers/saved');
    expect(sent(1).url).toBe(base + 'redteam/plugins/severity-overrides/rule');
  });

  it('distinguishes absent overrides from an empty override', async () => {
    reply({});
    expect(await getPluginSeverityOverridesFromCloud('saved')).toBeNull();
    expect(http).toHaveBeenCalledOnce();
    reply({ pluginSeverityOverrideId: 'rule' });
    reply({ id: 'rule', members: [] });
    expect(await getPluginSeverityOverridesFromCloud('saved')).toEqual({
      id: 'rule',
      severities: {},
    });
  });

  it.each([
    [403, 200],
    [200, 403],
  ])('rejects a denied lookup (reference %i, members %i)', async (reference, members) => {
    reply({ pluginSeverityOverrideId: 'rule' }, reference);
    reply({ id: 'rule', members: [] }, members);
    await expect(getPluginSeverityOverridesFromCloud('saved')).rejects.toThrow(
      'Failed to fetch plugin severity overrides from cloud',
    );
  });
});

describe('team policies', () => {
  it('encodes each requested ID and indexes names, severities and text by response ID', async () => {
    const policy = {
      name: '契約 & "terms" ' + 'x'.repeat(1000),
      severity: 'high',
      text: 'Original',
    };
    const unnamed = { name: '', severity: 'low', text: 'Fallback' };
    const legacy = { text: 'No name', severity: 'medium' };
    const ids = ['a&b', 'x=y#z', 'legacy'];
    const team = 'tenant &+?#';
    reply([
      { id: 'x=y#z', ...unnamed },
      { id: 'legacy', ...legacy },
      { id: 'a&b', ...policy },
    ]);
    const policies = await getPoliciesFromCloud(ids, team);
    expect(policies.size).toBe(3);
    expect(policies.get(ids[0])).toEqual(policy);
    expect(policies.get(ids[1])).toEqual(unnamed);
    expect(policies.get(ids[2])).toEqual(legacy);
    const url = new URL(sent().url);
    expect(url.pathname).toBe('/prefix/api/v1/custom-policies/');
    expect(url.searchParams.getAll('id').sort()).toEqual([...ids].sort());
    expect(url.searchParams.get('teamId')).toBe(team);
  });
  it('requests only the team when no IDs are specified', async () => {
    reply([]);
    expect(await getPoliciesFromCloud([], 'selected')).toEqual(new Map());
    expect(sent().url).toBe(base + 'custom-policies/?teamId=selected');
  });
  it.each(['denied', 'invalid JSON', 'network'])('rejects policy lookup on %s', async (failure) => {
    if (failure === 'network') {
      http.mockRejectedValueOnce(new Error('offline'));
    } else {
      http.mockResolvedValueOnce(
        failure === 'denied' ? Response.json([], { status: 403 }) : new Response('broken'),
      );
    }
    await expect(getPoliciesFromCloud(['p'], 'tenant')).rejects.toThrow(
      'Failed to fetch policies from cloud',
    );
  });
});

describe('team selection', () => {
  const teams = [
    {
      id: 'foreign',
      name: 'Default',
      slug: 'foreign-team',
      organizationId: 'other',
      createdAt: '2021-01-01',
    },
    {
      id: 'newer',
      name: 'Operations',
      slug: 'ops',
      organizationId: 'own',
      createdAt: '2024-01-01',
    },
    {
      id: 'oldest',
      name: 'Default',
      slug: 'own-team',
      organizationId: 'own',
      createdAt: '2023-01-01',
    },
  ];
  function select(id?: string) {
    cloudConfig.setCurrentOrganization('own');
    cloudConfig.setCurrentTeamId('foreign', 'other');
    if (id) {
      cloudConfig.setCurrentTeamId(id, 'own');
    }
  }

  it('uses only the candidate login header when requesting teams on the saved host', async () => {
    reply(teams);
    expect(
      await getUserTeams('https://reports.example/prefix', 'candidate-key', 'X-Custom-Auth'),
    ).toEqual(teams);
    expect(sent().url).toBe(base + 'users/me/teams');
    expect(sent().headers.get('X-Custom-Auth')).toBe('Bearer candidate-key');
    expect(sent().headers.has('Authorization')).toBe(false);
  });

  it('checks creation rights for the oldest team, preserving API order on ties', async () => {
    reply([teams[1], teams[0], { ...teams[0], id: 'tied' }]);
    reply([{ action: 'create', subject: 'Provider' }]);
    expect(await canCreateTargets(undefined)).toBe(true);
    expect(sent().url).toBe(base + 'users/me/teams');
    expect(sent().headers.get('authorization')).toBe('Bearer token');
    expect(sent(1).url).toBe(base + 'users/me/abilities?teamId=foreign');
    reply([]);
    await expect(canCreateTargets(undefined)).rejects.toThrow('No teams found');
  });

  it.each([
    ['newer', 'newer'],
    [undefined, 'oldest'],
    ['removed', 'oldest'],
    ['foreign', 'oldest'],
  ] as const)(
    'resolves saved team %s within the selected organization',
    async (saved, expected) => {
      select(saved);
      reply(teams);
      expect((await resolveTeamId()).id).toBe(expected);
      const reloaded = new CloudConfig();
      expect(reloaded.getCurrentTeamId('own')).toBe(expected);
      expect(reloaded.getCurrentTeamId('other')).toBe('foreign');
      expect(reloaded.getCurrentOrganizationId()).toBe('own');
    },
  );

  it.each([
    ['foreign', 'oldest'],
    ['newer', 'newer'],
  ])('migrates a legacy choice of %s to the token organization', async (legacy, expected) => {
    cloudConfig.setCurrentTeamId(legacy);
    reply({ organization: { id: 'own' } });
    reply(teams);
    expect((await resolveTeamId()).id).toBe(expected);
    expect(sent().url).toBe(base + 'users/me');
    const reloaded = new CloudConfig();
    expect(reloaded.getCurrentOrganizationId()).toBe('own');
    expect(reloaded.getCurrentTeamId('own')).toBe(expected);
    expect(reloaded.getCurrentTeamId()).toBe(legacy);
  });

  it.each([
    ['lookup failed', unavailable, true, 'Service Unavailable'],
    ['only foreign teams', () => reply([teams[0]]), true, 'promptfoo auth login --api-key'],
    ['fallback disabled', () => reply(teams), false, 'No team specified'],
  ] as const)('keeps saved choices on %s', async (_reason, prepare, fallback, error) => {
    select('removed');
    const prior = readGlobalConfig();
    prepare();
    await expect(resolveTeamId(undefined, fallback)).rejects.toThrow(error);
    expect(readGlobalConfig()).toEqual(prior);
  });

  it.each([
    ['unknown organization', unavailable, 'Could not determine the current organization'],
    [
      'no accessible team',
      () => reply({ organization: { id: 'own' } }),
      "No accessible teams in organization 'own'",
    ],
  ] as const)('keeps the legacy choice on %s', async (_reason, account, error) => {
    cloudConfig.setCurrentTeamId('foreign');
    account();
    reply([teams[0]]);
    const prior = readGlobalConfig();
    await expect(resolveTeamId()).rejects.toThrow(error);
    expect(readGlobalConfig()).toEqual(prior);
  });

  it.each([
    ['default', 'oldest'],
    ['ops', 'newer'],
    ['foreign-team', 'foreign'],
    ['foreign', 'foreign'],
  ])(
    'resolves explicit identifier %s before the stored selection',
    async (identifier, expected) => {
      select('removed');
      reply([{ ...teams[1], id: 'conflict', name: 'foreign', slug: 'foreign' }, ...teams]);
      expect((await resolveTeamId(identifier)).id).toBe(expected);
    },
  );
});

describe('organization label for reports', () => {
  const org = { id: 'org-1', name: 'Token Organization' };
  it.each([
    ['org-2', 'org-2', 'Selected Team', 'org-2', 'Selected Team'],
    ['org-2', 'org-1', 'Wrong Team', 'org-2', undefined],
    ['org-1', 'org-1', 'Token Organization', 'Token Organization', undefined],
    [undefined, 'org-1', 'Legacy Team', 'Token Organization', 'Legacy Team'],
  ] as const)(
    'labels organization %s with only its own team',
    async (selected, teamOrg, teamName, organizationName, expected) => {
      if (selected) {
        cloudConfig.setCurrentOrganization(selected);
      }
      cloudConfig.setCurrentTeamId('chosen', selected ?? org.id);
      reply({ organization: org });
      reply([
        { id: 'unselected', name: 'First Team', organizationId: teamOrg },
        { id: 'chosen', name: teamName, organizationId: teamOrg },
      ]);
      expect(await getOrgContext()).toEqual({ organizationName, teamName: expected });
    },
  );
  it('names the selected organization even if the team lookup fails', async () => {
    cloudConfig.setCurrentOrganization('org-2');
    cloudConfig.setCurrentTeamId('saved', 'org-2');
    reply({ organization: org });
    unavailable();
    expect(await getOrgContext()).toEqual({ organizationName: 'org-2' });
  });
  it('omits the context without a login or a successful identity lookup', async () => {
    http.mockRejectedValueOnce(new Error('offline'));
    expect(await getOrgContext()).toBeNull();
    cloudConfig.delete();
    expect(await getOrgContext()).toBeNull();
    expect(http).toHaveBeenCalledOnce();
  });
});

describe('config permissions', () => {
  const input = { providers: ['echo'] };
  const denied = { type: 'permission', id: 'access_denied', message: 'Access denied' };
  it('requires a login and providers before checking the server feature', async () => {
    await checkCloudPermissions({});
    cloudConfig.delete();
    await checkCloudPermissions(input);
    expect(http).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', undefined);
    __clearFeatureCache();
  });
  afterEach(__clearFeatureCache);
  it.each([
    ['an older deployment', () => reply({ buildDate: '2025-09-03T14:49:10Z' })],
    ['an unavailable version', () => http.mockRejectedValueOnce(new Error('offline'))],
  ] as const)('skips permission validation for %s', async (_case, prepare) => {
    prepare();
    await checkCloudPermissions(input);
    expect(http.mock.calls.map(([r]) => r.url)).toEqual(['https://reports.example/prefix/version']);
  });
  function permission(body: unknown, status = 200) {
    reply({ buildDate: '2025-09-03T14:49:11Z' });
    reply(body, status);
  }
  it('checks targets without disclosing prompts, credentials or other private eval data', async () => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-synthetic', '', 'org', 'tenant');
    const metadata = { configId: 'cfg', teamId: 'tenant' };
    const options = { label: 'alias', config: { linkedTargetId: providerUrl, apiKey: 'private' } };
    const config = {
      providers: [
        'p',
        { id: 'https://user:private@internal.example', label: 'alias' },
        { custom: { id: 'nested', ...options } },
        { [providerUrl]: { id: 'nested' } },
      ],
      prompts: ['private'],
      env: { OPENAI_API_KEY: 'private' },
      metadata: { ...metadata, extra: 'private' },
      tests: [{ vars: { secret: 'private' } }],
      redteam: { purpose: 'private' },
    };
    permission({ errors: [] });
    await checkCloudPermissions(config);
    const request = sent(1);
    expect(request.url).toBe('https://promptfoo.openai.com/api/v1/permissions/check');
    expect(request.method).toBe('POST');
    const payload = await request.json();
    expect(payload.config).toEqual({
      providers: [
        'p',
        { id: 'local', label: 'alias' },
        { id: 'local', config: { linkedTargetId: providerUrl } },
        providerUrl,
      ],
      prompts: [],
      metadata,
      redteam: {},
    });
    expect(UnifiedConfigSchema.safeParse(payload.config).success).toBe(true);
    expect(config.redteam.purpose).toBe('private');
  });
  it.each([
    'ruby:private.rb',
    'exec:python chain.py --api-key private',
    'https://internal.example/chat?key=private',
    'file:///private/target.yaml',
    'openai:{{env.PRIVATE}}',
    { 'exec:script private': { id: 'nested' } },
    { id: 'http', label: 'https://example.com/private' },
    { id: 'http', config: { linkedTargetId: providerUrl + '?key=private' } },
  ])('rejects sensitive target identifiers before checking permissions', async (provider) => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-synthetic', '', 'org', 'tenant');
    permission({ errors: [] });
    await expect(checkCloudPermissions({ providers: [provider] })).rejects.toThrow(
      ConfigPermissionError,
    );
    expect(http).toHaveBeenCalledOnce(); // version check only
  });

  it('checks the exact label and enforces denial without sending a command', async () => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-synthetic', '', 'org', 'tenant');
    permission({ errors: ['denied'] }, 403);
    const providers = [{ id: 'exec:python chain.py --api-key private', label: 'Local Agent' }];
    await expect(checkCloudPermissions({ providers })).rejects.toThrow('denied');
    expect((await sent(1).json()).config.providers).toEqual([
      { id: 'local', label: 'Local Agent' },
    ]);
  });

  it('rejects malformed cloud IDs before provider resolution or permission checks', async () => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-synthetic', '', 'org', 'tenant');
    await expect(getProviderFromCloud(providerId + '?key=private')).rejects.toThrow(
      ConfigPermissionError,
    );
    expect(http).not.toHaveBeenCalled();
    permission({ errors: [] });
    await expect(
      checkCloudPermissions({ providers: ['echo'], metadata: { teamId: 'user:private' } }),
    ).rejects.toThrow(ConfigPermissionError);
    expect(http).toHaveBeenCalledOnce();
  });

  it('sends provider and team details while excluding heavy and private test data', async () => {
    const visible = {
      providers: ['p', 'q'],
      prompts: ['hello'],
      metadata: { configId: 'cfg', teamId: 'tenant' },
    };
    const config = {
      ...visible,
      tests: [{ vars: { secret: 'test' } }],
      scenarios: [{ config: [{}], tests: [{ vars: { secret: 'case' } }] }],
      defaultTest: { vars: { secret: 'default' } },
      evaluateOptions: { maxConcurrency: 4 },
      redteam: { purpose: 'private' },
    };
    permission({ errors: [] });
    await checkCloudPermissions(config);
    const request = sent(1);
    expect(request.url).toBe(base + 'permissions/check');
    expect(request.method).toBe('POST');
    expect(await request.json()).toEqual({ config: { ...visible, redteam: {} } });
    expect(config.redteam.purpose).toBe('private');
  });
  it('checks an explicitly empty provider list', async () => {
    permission({ success: true });
    await checkCloudPermissions({ providers: [] });
    expect(await sent(1).json()).toEqual({ config: { providers: [] } });
  });
  it.each([
    [
      { errors: ['Legacy error', denied] },
      'config unknown: Legacy error, permission access_denied: Access denied',
    ],
    [{ error: 'Missing license' }, 'config unknown: Missing license'],
    [null, 'config unknown: Unknown error'],
    [[], 'config unknown: Unknown error'],
    [{ errors: [null] }, 'config unknown: Unknown error'],
    [{ errors: [{ ...denied, message: null }] }, 'config unknown: Unknown error'],
    [{ errors: [] }, 'config unknown: Permission check failed'],
    [{ error: { message: 'Forbidden' } }, 'config unknown: Permission check failed'],
  ])('denies access on 403 with %j', async (body, message) => {
    permission(body, 403);
    const result = checkCloudPermissions(input);
    await expect(result).rejects.toBeInstanceOf(ConfigPermissionError);
    await expect(result).rejects.toThrow('Permission denied: ' + message);
  });
  it('denies access when the 403 body cannot be parsed', async () => {
    reply({ buildDate: '2025-09-03T14:49:11Z' });
    http.mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
    const result = checkCloudPermissions(input);
    await expect(result).rejects.toBeInstanceOf(ConfigPermissionError);
    await expect(result).rejects.toThrow('Permission denied: config unknown: Unknown error');
  });
  it('denies a successful response that reports validation errors', async () => {
    permission({ errors: [denied, { type: 'config', id: 'invalid', message: 'Bad config' }] });
    const result = checkCloudPermissions(input);
    await expect(result).rejects.toBeInstanceOf(ConfigPermissionError);
    await expect(result).rejects.toThrow(
      'Not able to continue with config: permission access_denied: Access denied, config invalid: Bad config',
    );
  });
  it('allows evaluation through service and connection failures', async () => {
    permission(null, 500);
    reply({ errors: [denied] }, 503);
    http.mockRejectedValueOnce(new Error('offline'));
    await checkCloudPermissions(input);
    await checkCloudPermissions(input);
    await checkCloudPermissions(input);
    expect(http.mock.calls.slice(1).map(([r]) => r.url)).toEqual(
      Array(3).fill(base + 'permissions/check'),
    );
  });
});

describe('linked target validation', () => {
  it('looks up the ID without requiring a UUID', async () => {
    reply({ config: { id: 'echo' } });
    await validateLinkedTargetId('promptfoo://provider/custom');
    expect(sent().url).toBe(base + 'providers/custom');
  });
  it('enforces the prefix offline and skips the existence check', async () => {
    cloudConfig.delete();
    await validateLinkedTargetId(providerUrl);
    const invalid = validateLinkedTargetId('wrong://id');
    await expect(invalid).rejects.toThrow('Invalid linkedTargetId format: "wrong://id"');
    await expect(invalid).rejects.toThrow('promptfoo://provider/');
    await expect(invalid).rejects.toThrow('/redteam/targets');
    expect(http).not.toHaveBeenCalled();
  });
  it('gives actionable guidance for an inaccessible linked target', async () => {
    reply({ config: { id: 'echo' } }, 404);
    const result = validateLinkedTargetId(providerUrl);
    await expect(result).rejects.toThrow('linkedTargetId not found');
    await expect(result).rejects.toThrow(providerUrl);
    await expect(result).rejects.toThrow('promptfoo auth whoami');
    await expect(result).rejects.toThrow('https://reports.example/prefix/redteam/targets');
  });
});

it.each([
  ['https://api.promptfoo.app', 'https://www.promptfoo.app'],
  ['https://API.promptfoo.app:443/', 'https://www.promptfoo.app'],
  ['https://on-prem.example.test/api', 'https://on-prem.example.test'],
  ['https://api', 'https://api'],
  ['https://user:private@reports.example/api?token=secret', 'https://reports.example'],
  ['invalid-host', '<cloud dashboard>'],
  ['https://api:3201/prefix/api/', 'https://api:3201/prefix'],
])('links to the dashboard for %s', async (api, app) => {
  cloudConfig.delete();
  vi.stubEnv('PROMPTFOO_CLOUD_API_URL', api);
  await expect(validateLinkedTargetId('invalid')).rejects.toThrow(app + '/redteam/targets');
});

it('uses a separate app URL saved with a self-hosted API', async () => {
  cloudConfig.setApiHost('https://example.org:3201');
  cloudConfig.setAppUrl('https://example.org/view/');
  await expect(validateLinkedTargetId('invalid')).rejects.toThrow(
    'https://example.org/view/redteam/targets',
  );
});

it('respects a public dashboard saved with a private API proxy', async () => {
  cloudConfig.setApiHost('https://proxy.example/api');
  cloudConfig.setAppUrl('https://www.promptfoo.app');
  await expect(validateLinkedTargetId('invalid')).rejects.toThrow(
    'https://www.promptfoo.app/redteam/targets',
  );
});
