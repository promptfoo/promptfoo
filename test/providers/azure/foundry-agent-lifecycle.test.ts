import { ClientSecretCredential } from '@azure/identity';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import { ProviderOptionsSchema } from '../../../src/validators/providers';
import { createDeferred } from '../../util/utils';
import { withoutCache } from '../openai/shared';
import {
  agent,
  mockFoundry,
  projectUrl,
  createProvider as provider,
  token,
} from './foundry-agent-transport';

const principals = vi.hoisted(() => vi.fn());
vi.mock('@azure/identity', async (importOriginal) => {
  const identity = await importOriginal<typeof import('@azure/identity')>();
  return {
    ...identity,
    ClientSecretCredential: class extends identity.ClientSecretCredential {
      constructor(...args: ConstructorParameters<typeof identity.ClientSecretCredential>) {
        super(...args);
        principals(...args);
      }
    },
  };
});

const missing = () => Response.json({ error: { message: 'missing agent' } }, { status: 404 });
const success = { output: 'ok' };

describe('Foundry client lifecycle', () => {
  const { lookup, respond, getToken } = mockFoundry();
  aroundEach(withoutCache);
  beforeEach(() => {
    principals.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shares pending lookup even when its first caller cancels', async () => {
    const pending = createDeferred<Response>();
    lookup.mockReturnValueOnce(pending.promise);
    const p = provider();
    const controller = new AbortController();
    const cancelled = p.callApi('cancelled', undefined, { abortSignal: controller.signal });
    const active = p.callApi('active');
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(respond).not.toHaveBeenCalled();
    pending.resolve(Response.json(agent));
    expect(await active).toMatchObject(success);
    expect(await p.callApi('later')).toMatchObject(success);
    expect(lookup).toHaveBeenCalledOnce();
    expect(respond.mock.calls.map(([body]) => body.input[0].content)).toEqual(['active', 'later']);
    expect(new Set(getToken.mock.contexts).size).toBe(1);
  });

  it('retries project initialization after the credential chain is reconfigured', async () => {
    vi.stubEnv('AZURE_TOKEN_CREDENTIALS', 'unknown');
    const p = provider();
    for (const result of await Promise.all([p.callApi('one'), p.callApi('two')])) {
      expect(result.error).toContain('AZURE_TOKEN_CREDENTIALS');
    }
    expect(lookup).not.toHaveBeenCalled();
    vi.stubEnv('AZURE_TOKEN_CREDENTIALS', 'dev');
    expect(await p.callApi('recovered')).toMatchObject(success);
  });

  it('shares a failed lookup and keeps the project credential for a fresh lookup', async () => {
    lookup
      .mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(
        Response.json({ error: { message: 'listing forbidden' } }, { status: 403 }),
      );
    const p = provider();
    for (const result of await Promise.all([p.callApi('one'), p.callApi('two')])) {
      expect(result.error).toContain('listing forbidden');
    }
    expect(respond).not.toHaveBeenCalled();
    expect(await p.callApi('recovered')).toMatchObject(success);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(new Set(getToken.mock.contexts).size).toBe(1);
  });

  it.each([
    ['insufficient_quota', 'rate_limit'],
    ['credit_balance_exhausted', 'quota'],
  ])('classifies %s with retry headers from a failed project lookup', async (code, kind) => {
    vi.useFakeTimers();
    lookup
      .mockResolvedValueOnce(missing())
      .mockImplementation(async () =>
        Response.json(
          { error: { code, message: 'listing failed' } },
          { status: 429, headers: { 'Retry-After': '2' } },
        ),
      );
    const pending = provider().callApi('hello');
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.metadata).toMatchObject({
      rateLimitKind: kind,
      http: { status: 429, headers: { 'retry-after': '2' } },
    });
    expect(result.error).toContain(code);
    expect(respond).not.toHaveBeenCalled();
  });

  it.each([agent.name, agent.id])(
    'resolves %s on a later page after a failed lookup',
    async (name) => {
      const decoy = { ...agent, id: 'other_id', name: 'other-agent' };
      lookup
        .mockResolvedValueOnce(missing())
        .mockResolvedValueOnce(Response.json({ data: [decoy] }))
        .mockResolvedValueOnce(missing())
        .mockResolvedValueOnce(Response.json({ data: [decoy], last_id: decoy.id, has_more: true }))
        .mockResolvedValueOnce(Response.json({ data: [agent], has_more: false }));
      const p = provider({}, name);
      const missingAgent = await p.callApi('missing');
      expect(missingAgent.error).toContain(name);
      expect(missingAgent.error).toContain('was not found');
      expect(missingAgent.error).toContain('azure:foundry-agent:<agent-name>');
      expect(respond).not.toHaveBeenCalled();
      expect(await Promise.all([p.callApi('one'), p.callApi('two')])).toMatchObject([
        success,
        success,
      ]);
      const list = projectUrl + '/agents';
      const get = list + '/' + name;
      expect(lookup.mock.calls.map(([req]) => req.url.split('?')[0])).toEqual([
        get,
        list,
        get,
        list,
        list,
      ]);
      expect(new URL(lookup.mock.calls[4][0].url).searchParams.get('after')).toBe(decoy.id);
      for (const [body] of respond.mock.calls) {
        expect(body.agent_reference).toEqual({ type: 'agent_reference', name: agent.name });
        expect(body).not.toHaveProperty('agent');
      }
    },
  );

  it('returns a failed refresh of a near-expiry model token and recovers on the next call', async () => {
    vi.useFakeTimers();
    getToken
      .mockResolvedValueOnce(token('lookup'))
      .mockResolvedValueOnce({ token: 'short-lived', expiresOnTimestamp: Date.now() + 1500 })
      .mockRejectedValue(new Error('identity outage'));
    const p = provider();
    expect(await p.callApi('first')).toMatchObject(success);
    expect((await p.callApi('second')).error).toContain('identity outage');
    await vi.advanceTimersByTimeAsync(3000);
    getToken.mockResolvedValue(token('recovered'));
    expect(await p.callApi('third')).toMatchObject(success);
    expect(respond.mock.calls.map(([, req]) => req.headers.get('authorization'))).toEqual([
      'Bearer short-lived',
      'Bearer recovered',
    ]);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('uses each selected project and its credential for both agent lookup and responses', async () => {
    const otherUrl = 'https://other.fixture.invalid/api/projects/other-project';
    const env = { AZURE_AI_PROJECT_URL: otherUrl };
    vi.stubEnv('AZURE_AI_PROJECT_URL', 'https://ambient.example.org');
    const path = 'azure:foundry-agent:' + agent.name;
    const first = await loadApiProvider(path, { options: { env, config: { projectUrl } } });
    const second = await loadApiProvider(path, { options: ProviderOptionsSchema.parse({ env }) });
    const credentials = new Map<object, string>();
    getToken.mockImplementation(async function (this: object) {
      if (!credentials.has(this)) {
        credentials.set(this, 'token-' + credentials.size);
      }
      return token(credentials.get(this));
    });

    for (const p of [first, second]) {
      expect(await p.callApi('hello')).toMatchObject(success);
    }
    for (const [index, url] of [projectUrl, otherUrl].entries()) {
      const [get] = lookup.mock.calls[index];
      const [, post] = respond.mock.calls[index];
      expect(get.url.split('?')[0]).toBe(url + '/agents/' + agent.name);
      expect(post.url).toBe(url + '/openai/v1/responses');
      for (const request of [get, post]) {
        expect(request.headers.get('authorization')).toBe('Bearer token-' + index);
      }
    }
    for (const [scope] of getToken.mock.calls) {
      expect([scope].flat()).toEqual(['https://ai.azure.com/.default']);
    }
  });
  it('hands explicit service principals to separate project clients without invoking ambient discovery', async () => {
    vi.stubEnv('AZURE_AUTHORITY_HOST', 'https://login.microsoftonline.us');
    vi.stubEnv('AZURE_TOKEN_CREDENTIALS', 'prod');
    const owners = new Map<ClientSecretCredential, string>();
    vi.spyOn(ClientSecretCredential.prototype, 'getToken').mockImplementation(async function (
      this: ClientSecretCredential,
    ) {
      if (!owners.has(this)) {
        owners.set(this, 'principal-' + owners.size);
      }
      return token(owners.get(this));
    });
    for (const [index, tenant] of ['one', 'two'].entries()) {
      const azureAuthorityHost = index === 1 ? 'https://login.chinacloudapi.cn' : undefined;
      const p = provider({
        azureTenantId: tenant,
        azureClientId: 'client-' + tenant,
        azureClientSecret: 'fixture-' + tenant,
        azureAuthorityHost,
      });
      expect(await p.callApi('same prompt')).toMatchObject(success);
      expect(principals).toHaveBeenCalledWith(tenant, 'client-' + tenant, 'fixture-' + tenant, {
        authorityHost: azureAuthorityHost,
      });
      expect(lookup.mock.lastCall![0].headers.get('authorization')).toBe(
        'Bearer principal-' + index,
      );
      expect(respond.mock.lastCall![1].headers.get('authorization')).toBe(
        'Bearer principal-' + index,
      );
    }
    expect(getToken).not.toHaveBeenCalled();
  });

  it('binds file identities to their clients without borrowing secrets from another scope', async () => {
    vi.stubEnv('AZURE_CLIENT_SECRET', 'host');
    vi.spyOn(ClientSecretCredential.prototype, 'getToken').mockResolvedValue(token('explicit'));
    const instances = ['one', 'two'].map((id) =>
      cliState.withEnvFileOverrides(
        {
          AZURE_TENANT_ID: 'tenant',
          AZURE_CLIENT_ID: id,
          AZURE_CLIENT_SECRET: id,
          AZURE_AUTHORITY_HOST: 'https://login.microsoftonline.us',
        },
        () => provider(),
      ),
    );
    for (const p of instances) {
      expect(await p.callApi('hello')).toMatchObject(success);
    }
    for (const id of ['one', 'two']) {
      expect(principals).toHaveBeenCalledWith('tenant', id, id, {
        authorityHost: 'https://login.microsoftonline.us',
      });
    }
    expect(process.env.AZURE_CLIENT_SECRET).toBe('host');
    expect(getToken).not.toHaveBeenCalled();
    expect(() =>
      cliState.withEnvFileOverrides({ AZURE_CLIENT_ID: 'one', AZURE_TENANT_ID: 'tenant' }, () =>
        provider(),
      ),
    ).toThrow('one environment scope');
    expect(() =>
      cliState.withEnvFileOverrides({ AZURE_FEDERATED_TOKEN_FILE: 'file' }, () => provider()),
    ).toThrow('host environment');
  });

  it.each([
    { azureClientSecret: 'fixture-incomplete' },
    { azureClientId: 'fixture-client', azureClientSecret: 'fixture-incomplete' },
    { azureTenantId: 'fixture-tenant', azureClientSecret: 'fixture-incomplete' },
    { azureTenantId: 'fixture-tenant', azureClientId: 'fixture-client', azureClientSecret: '' },
  ])(
    'rejects incomplete explicit secret credentials before using ambient credentials or a cached response',
    (partial) => {
      expect(() => provider(partial)).toThrow(/azureClientId, azureTenantId and azureClientSecret/);
      expect(getToken).not.toHaveBeenCalled();
    },
  );

  it('rejects an explicit secret when the host restricts Azure credential discovery to its CLI', async () => {
    vi.stubEnv('AZURE_TOKEN_CREDENTIALS', 'AzureCliCredential');
    const p = provider({
      azureTenantId: 'tenant',
      azureClientId: 'client',
      azureClientSecret: 'secret',
    });
    expect(await p.callApi('hello')).toMatchObject({
      error: expect.stringContaining('AZURE_TOKEN_CREDENTIALS'),
    });
    expect(getToken).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('shares a project client initialization failure and retries the project', async () => {
    const rest = await import('@azure-rest/core-client');
    const project = vi.spyOn(rest, 'getClient').mockImplementationOnce(() => {
      throw new Error('temporary project failure');
    });
    const p = provider();
    for (const result of await Promise.all([p.callApi('one'), p.callApi('two')])) {
      expect(result.error).toContain('temporary project failure');
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(project).toHaveBeenCalledOnce();
    expect(await p.callApi('recovered')).toMatchObject(success);
  });

  it('retries OpenAI client construction without repeating successful initialization', async () => {
    const { FoundryProjectClient } = await import(
      '../../../src/providers/azure/foundryProjectClient'
    );
    vi.spyOn(FoundryProjectClient.prototype, 'getOpenAIClient').mockImplementationOnce(() => {
      throw new Error('temporary client failure');
    });
    const p = provider();
    expect((await p.callApi('hello')).error).toContain('temporary client failure');
    expect(await p.callApi('recovered')).toMatchObject(success);
    expect(lookup).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledOnce();
  });
});
