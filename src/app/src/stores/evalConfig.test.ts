import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useStore } from './evalConfig';

import type { UnifiedConfig } from '../../../types/index';

function savedConfig() {
  return JSON.parse(localStorage.getItem('promptfoo')!).state.config;
}

function rehydrateLegacy(config: unknown) {
  useStore.getState().reset();
  localStorage.setItem('promptfoo', JSON.stringify({ state: { config }, version: 0 }));
  return useStore.persist.rehydrate();
}

// Raw YAML may reach the store before schema validation. The draft retains credentials
// for the current evaluation, while the localStorage copy is safe to restore.
function expectSaved(draft: Record<string, unknown>, saved: Record<string, unknown>) {
  useStore.getState().setConfig(structuredClone(draft) as Partial<UnifiedConfig>);
  expect(useStore.getState().config).toEqual(draft);
  expect(savedConfig()).toEqual(saved);
}

const http = (config: Record<string, unknown>) => ({ id: 'http', config });

function expectSavedHttp(draft: Record<string, unknown>, saved: Record<string, unknown>) {
  expectSaved({ providers: [http(draft)] }, { providers: [http(saved)] });
}

const gateway = 'https://user:private@api.example.test/v1?token=secret&region=us';
const savedGateway = 'https://[REDACTED]@api.example.test/v1?token=[REDACTED]&region=us';
const token = 'sk-abcdefghijklmnopqrstuvwxyz1234567890';
const publicHeaders = { 'x-trace-id': 'visible' };
const privateHeaders = {
  ...publicHeaders,
  Authorization: 'Bearer secret',
  'X-Api-Key': 'secret',
  'X-Honeycomb-Team': 'secret',
  'X-Observability-Team': 'Bearer neutral-header-token-1234567890',
};

describe('evalConfig store', () => {
  beforeEach(() => {
    localStorage.clear();
    useStore.getState().reset();
  });

  afterEach(() => {
    useStore.getState().reset();
    localStorage.clear();
  });

  describe('typed local provider imports', () => {
    it('chooses the local endpoint by map route even when the display ID is empty or names a different provider', async () => {
      const config = { type: 'vllm', temperature: 0.2 };
      const local = {
        ...config,
        apiBaseUrl: 'http://localhost:8000/v1',
        apiKeyRequired: false,
        useDefaultApiKey: false,
      };
      const providers = [
        { 'openai:chat:blank': { id: '', config } },
        { 'openai:chat:gpt-4o': { id: 'anthropic:messages:identity', config } },
        { 'openai:chat:named': { id: 'local-target', config } },
        { 'anthropic:messages:claude-sonnet': { id: 'openai:chat:identity', config } },
      ];
      const expected = [
        { 'openai:chat:blank': { id: '', config: local } },
        { 'openai:chat:gpt-4o': { id: 'anthropic:messages:identity', config: local } },
        { 'openai:chat:named': { id: 'local-target', config: local } },
        { 'anthropic:messages:claude-sonnet': { id: 'openai:chat:identity', config } },
      ];
      useStore
        .getState()
        .updateConfig({ providers: structuredClone(providers) as UnifiedConfig['providers'] });
      expect(useStore.getState().config.providers).toEqual(expected);
      await rehydrateLegacy({ providers });
      expect(useStore.getState().config.providers).toEqual(expected);
      expect(useStore.getState().getTestSuite().providers).toEqual(expected);
      expect(savedConfig().providers).toEqual(expected);
    });

    it('does not repair malformed configs or change nonlocal providers', () => {
      const providers = [
        ...[null, [], 'invalid'].map((config) => ({ id: 'openai:chat:gpt-4o', config })),
        { id: 'anthropic:messages:claude-sonnet', config: { type: 'vllm' } },
        { id: 'openai:chat:gpt-4o', config: { temperature: 0.2 } },
      ];
      useStore.getState().setConfig({ providers: providers as UnifiedConfig['providers'] });
      expect(useStore.getState().config.providers).toEqual(providers);
    });
  });

  describe('default API key selector persistence', () => {
    const local = {
      type: 'vllm',
      apiBaseUrl: 'http://localhost:8000/v1',
      apiKeyRequired: false,
      useDefaultApiKey: false,
    };

    it.each([
      ['useDefaultApiKey', '{{ local_secret }}', {}],
      ['use_default_api_key', '{{ local_secret | trim }}', {}],
      ['use-default-api-key', '{{ local_secret | unsafe_filter }}', {}],
      ['useDefaultApiKey', '{{ local_secret | trim }}', local],
    ] as const)(
      'removes referenced vars for %s=%s on save and legacy import',
      async (name, value, options) => {
        const config = {
          providers: [
            { id: 'openai:chat:gpt-4o', config: { ...options, [name]: value, temperature: 0.2 } },
          ],
          defaultTest: { vars: { local_secret: 'synthetic-short-value', visible: 'keep' } },
          tests: [{ vars: { local_secret: 'synthetic-test-value', visible: 'also keep' } }],
        };
        const expected = {
          providers: [{ id: 'openai:chat:gpt-4o', config: { ...options, temperature: 0.2 } }],
          defaultTest: { vars: { visible: 'keep' } },
          tests: [{ vars: { visible: 'also keep' } }],
        };
        expectSaved(config, expected);

        await rehydrateLegacy(config);
        const { providers, defaultTest, tests } = useStore.getState().config;
        expect({ providers, defaultTest, tests }).toEqual(expected);
        expect(localStorage.getItem('promptfoo')).not.toMatch(
          /local_secret|synthetic-short-value|synthetic-test-value/,
        );
      },
    );
  });

  describe('config management', () => {
    it('merges edits into the draft and replaces the draft on import', () => {
      const prompts = ['First', 'Second'];
      const provider = {
        id: 'openai:chat',
        config: { type: 'vllm' as const, useDefaultApiKey: '{{ env.LOCAL_SOURCE }}' },
      };
      useStore.getState().setConfig({
        description: 'Imported',
        prompts,
        providers: [provider],
        env: { LOCAL_SOURCE: 'SHORT' },
      });
      useStore.getState().updateConfig({ description: 'Edited' });
      expect(useStore.getState().getTestSuite()).toMatchObject({ description: 'Edited', prompts });
      expect(localStorage.getItem('promptfoo')).not.toContain('SHORT');
      const imported = { providers: ['echo'], env: { LOCAL_SOURCE: 'ordinary replacement' } };
      useStore.getState().setConfig(imported);
      expect(useStore.getState().config).toEqual(imported);
      expect(savedConfig()).toEqual(imported);
    });

    it('keeps provider and environment credentials in the launch after an edit and clears legacy copies on reload', async () => {
      const env = { OPENAI_API_HOST: 'https://api.example.com', AWS_BEDROCK_REGION: 'us-east-1' };
      const id = 'openai:gpt-4o';
      const config = { headers: publicHeaders, temperature: 0.4 };
      const saved = { description: 'draft', env, providers: [{ id, config }] };
      const input = {
        ...saved,
        env: { ...env, OPENAI_API_KEY: 'old-env' },
        providers: [
          {
            id,
            config: {
              ...config,
              apiKey: 'old-key',
              headers: { ...publicHeaders, Authorization: 'Bearer old-token' },
            },
          },
        ],
      };
      useStore.getState().updateConfig(structuredClone(input));
      expect(useStore.getState().getTestSuite()).toMatchObject(input);
      expect(savedConfig().env).toEqual(env);
      expect(savedConfig().providers).toEqual(saved.providers);
      await rehydrateLegacy(input);
      expect(useStore.getState().config.env).toEqual(env);
      expect(useStore.getState().config.providers).toEqual(saved.providers);
      expect(savedConfig()).toMatchObject(saved);
      expect(localStorage.getItem('promptfoo')).not.toContain('old-');
    });

    it('masks ambient Anthropic headers on custom endpoints after draft reload', async () => {
      const provider = {
        id: 'anthropic:messages:example',
        config: { apiBaseUrl: 'https://proxy.test' },
      };
      const draft = {
        env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Proxy: suite-secret' },
        providers: [{ ...provider, env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Proxy: target-secret' } }],
      };
      const mask = { ANTHROPIC_CUSTOM_HEADERS: '' };
      const restored = { env: mask, providers: [{ ...provider, env: mask }] };
      expectSaved(draft, restored);
      await useStore.persist.rehydrate();
      expect(useStore.getState().getTestSuite()).toMatchObject(restored);
      await rehydrateLegacy(draft);
      expect(useStore.getState().getTestSuite()).toMatchObject(restored);
    });

    it('strips credential keys and recognizable secrets under neutral environment names', () => {
      const env = {
        API_BASE_URL: 'https://api.example.com',
        MAX_RETRIES: '3',
        SERVICE_REGION: 'us-east-1',
      };
      const config = { endpoint: 'https://example.com', timeoutMs: 5000 };
      expectSaved(
        {
          env: {
            ...env,
            BEARER_TOKEN: 'a',
            ACCESS_TOKEN: 'b',
            REFRESH_TOKEN: 'c',
            AWS_SECRET_ACCESS_KEY: 'd',
            GITHUB_TOKEN: 'e',
            DATABASE_PASSWORD: 'f',
            SERVICE_AUTH: 'Bearer neutral-service-token-1234567890',
            CONFIG_VALUE: token,
            DATABASE_URL: 'https://db-user:db-password@db.example.test/app',
            SERVICE_URL: 'https://api.example.test/v1?token=url-env-secret',
          },
          providers: [
            http({
              ...config,
              bearerToken: 'a',
              access_token: 'b',
              refreshToken: 'c',
              privateKey: 'd',
              pfxPassword: 'e',
              keystorePassphrase: 'f',
              'x-api-key': 'g',
              signature: 'h',
              cookie: 'i',
              SSHKey: 'a',
              IDToken: 'b',
              JWTToken: 'c',
              XAPIKey: 'd',
              JSONWebToken: 'e',
              accessTokens: 'f',
              cookies: 'g',
              secrets: 'h',
              passwords: 'i',
            }),
          ],
        },
        { env, providers: [http(config)] },
      );
    });

    it('sanitizes every executable provider slot and preserves ordinary payloads', () => {
      function suite(provider: unknown) {
        const test = {
          provider,
          options: { provider },
          vars: { payload: { provider: { apiKey: 'ordinary input' } } },
          assert: [
            { type: 'equals', value: { provider: { apiKey: 'expected output' } } },
            { type: 'llm-rubric', value: 'correct', provider },
          ],
        };
        return {
          targets: [provider],
          defaultTest: test,
          tests: [test],
          scenarios: [{ config: [test], tests: [test] }],
          redteam: {
            provider,
            strategies: [
              { id: 'crescendo', config: { redteamProvider: provider, stateful: true } },
            ],
          },
        };
      }
      const config = { endpoint: 'https://example.com' };
      expectSaved(suite(http({ ...config, apiKey: 'secret' })), suite(http(config)));
    });

    it('scrubs executable configs in prompts, test options, graders, redteam plugins and metadata', () => {
      function suite(config: Record<string, unknown>) {
        const plugin = { id: 'file://plugin.js', config };
        const test = {
          assert: [{ type: 'javascript', value: 'file://assertion.js', config }],
          options: { ...config, transform: 'json.output', maxResponseTokens: 256 },
          metadata: {
            pluginConfig: config,
            strategyConfig: { redteamProvider: http(config), stateful: true },
            resultPayload: { apiKey: 'ordinary metadata' },
          },
        };
        return {
          prompts: [
            'Plain string prompt',
            { raw: 'Hello {{name}}', label: 'Inline prompt', config },
          ],
          defaultTest: test,
          tests: [test],
          redteam: { plugins: [plugin], strategies: [plugin] },
        };
      }
      const config = { temperature: 0.1, mode: 'strict', purpose: 'visible', stateful: true };
      expectSaved(
        suite({ ...config, headers: privateHeaders, apiKey: 'secret', endpoint: gateway }),
        suite({ ...config, headers: publicHeaders, endpoint: savedGateway }),
      );
    });

    it('redacts credentials for a standalone and a listed test generator', () => {
      const generator = {
        path: 'file://generate-tests.ts',
        config: { dataset: 'truthfulqa', endpoint: savedGateway },
      };
      const input = {
        ...generator,
        config: { ...generator.config, apiKey: 'secret', endpoint: gateway },
      };
      expectSaved({ tests: [input] }, { tests: [generator] });
      expectSaved(
        {
          tests: {
            path: 'file://generate-tests.py',
            config: { clientSecret: 'secret', split: 'validation' },
          },
        },
        { tests: { path: 'file://generate-tests.py', config: { split: 'validation' } } },
      );
    });

    it('sanitizes provider IDs, map keys and inline credentials in every test filter', () => {
      const sas = 'az://account/container/provider.yaml?sp=r&sig=secret&se=2026-06-01';
      const safeSas = 'az://account/container/provider.yaml?sp=r&sig=[REDACTED]&se=2026-06-01';
      function suite(url: string, file: string, provider: unknown) {
        const plain = ['openai:gpt-4o', 'file://provider.py'];
        const map = { [url]: { config: { region: 'us' } } };
        const providers = [url, map, { [file]: { config: { region: 'eu' } } }, provider, ...plain];
        const test = { providers };
        return {
          providers,
          prompts: ['main'],
          providerPromptMap: { [url]: ['main'] },
          defaultTest: test,
          tests: [
            test,
            { providers: [url, ...plain] },
            { providers: map },
            { providers: provider },
          ],
          scenarios: [{ tests: [test] }],
        };
      }
      expectSaved(
        suite(gateway, sas, http({ apiKey: 'secret', headers: privateHeaders })),
        suite(savedGateway, safeSas, http({ headers: publicHeaders })),
      );
    });

    it('scrubs a userinfo-only map key in singular provider slots', () => {
      function suite(id: string) {
        const provider = { [id]: { config: { temperature: 0 } } };
        const test = { provider, assert: [{ type: 'llm-rubric', provider }] };
        return {
          defaultTest: test,
          tests: [test],
          scenarios: [{ tests: [test] }],
          redteam: { provider },
        };
      }
      // No credential name in this URL can mask a missed key lookup.
      expectSaved(
        suite('https://svc:hunter2@grader.example.com/v1'),
        suite('https://[REDACTED]@grader.example.com/v1'),
      );
    });

    it('scrubs map keys even when a non-record sibling bypasses provider-map detection', () => {
      const region = { config: { region: 'eu' } };
      const prompts = ['Hello {{topic}}'];
      const map = {
        'https://mixed-user:mixed-password@api.example.com/v1?token=mixed-token-secret&region=us': {
          config: { region: 'us' },
        },
        'https://svc:hunter2@api.example.com/v1': region,
        prompts,
      };
      const safe = { 'https://[REDACTED]@api.example.com/v1': region, prompts };
      const test = { providers: [map] };
      const saved = { providers: [safe] };
      expectSaved({ defaultTest: test, tests: [test] }, { defaultTest: saved, tests: [saved] });
    });

    it('scrubs stray provider credentials and headers while keeping model-facing schemas', () => {
      const tools = [
        {
          type: 'function',
          function: {
            name: 'login',
            parameters: { type: 'object', properties: { password: { type: 'string' } } },
          },
        },
      ];
      const provider = {
        id: 'http',
        stray: 'unrelated',
        headers: { 'Content-Type': 'application/json' },
        tools,
      };
      const unsafe = {
        ...provider,
        headers: { ...provider.headers, 'X-Auth': 'short' },
        apiKey: 'secret',
      };
      expectSaved(
        {
          providers: [unsafe],
          targets: [{ id: 'http', accessToken: 'secret' }],
          tests: [{ providers: [unsafe] }],
        },
        { providers: [provider], targets: [{ id: 'http' }], tests: [{ providers: [provider] }] },
      );
    });

    it('retains configuration with credential-like names while removing inline secrets', () => {
      const publicOptions = {
        apiKeyEnvar: 'CUSTOM_HTTP_API_KEY',
        apiBearerTokenEnvar: 'CUSTOM_WATSONX_BEARER',
        apiKeyRequired: false,
        useDefaultApiKey: false,
        auth: {
          type: 'oauth',
          tokenUrl: 'https://auth.example.com/oauth/token',
          clientId: 'client-id',
          keyName: 'X-API-Key',
        },
        keyFilename: '/var/run/secrets/service-account.json',
        googleAuthOptions: { keyFilename: '/var/run/secrets/another.json' },
        azureTokenScope: 'https://cognitiveservices.azure.com/.default',
        maxTokens: 256,
        maxOutputTokens: 384,
        max_tokens: 128,
        max_completion_tokens: 64,
        max_new_tokens: 32,
        max_tokens_to_sample: 64,
        maxResponseTokens: 128,
        max_thinking_tokens: 4096,
        thinking: { type: 'enabled', budget_tokens: 2048 },
        isPayPerToken: true,
        prompt_cache_key: 'partition-a',
        session_key: 'session-continuity-id',
        signatureAlgorithm: 'HMAC-SHA256',
        signatureDataTemplate: '{{body}}',
        signatureRefreshBufferMs: 30_000,
        signatureValidityMs: 300_000,
        tokenEstimation: { enabled: true, multiplier: 1.5 },
        privateKeyPath: '/var/run/certs/signing-key.pem',
        keyAlias: 'service-signing-key',
        tls: {
          keyInputType: 'path',
          keyPath: '/var/run/certs/client.key',
          certPath: '/var/run/certs/client.crt',
        },
      };
      const publicEnv = {
        AZURE_TOKEN_SCOPE: 'https://cognitiveservices.azure.com/.default',
        OPENAI_MAX_TOKENS: '512',
        OPENAI_MAX_COMPLETION_TOKENS: '128',
        LANGFUSE_PUBLIC_KEY: 'pk-langfuse-public-id',
      };
      useStore.getState().updateConfig({
        providers: [
          {
            id: 'http',
            config: {
              ...structuredClone(publicOptions),
              auth: {
                ...publicOptions.auth,
                clientSecret: 'private-client',
                keyValue: 'private-key-value',
              },
              signature: 'private-signature',
              privateKey: 'private-key',
              tls: { ...publicOptions.tls, key: 'private-client-key' },
            },
          },
        ],
        env: {
          ...publicEnv,
          OPENAI_API_KEY: 'private-openai-key',
          GITHUB_TOKEN: 'private-github-token',
          LANGFUSE_SECRET_KEY: 'sk-langfuse-private-value',
        },
      });
      expect(savedConfig().providers[0].config).toEqual(publicOptions);
      expect(savedConfig().env).toEqual(publicEnv);
      expect(localStorage.getItem('promptfoo')).not.toContain('private-');
    });

    it('removes sources of credential templates and preserves ordinary input variables', () => {
      const headers = {
        Authorization: 'Bearer {{ api_token }}',
        'X-Remote-Authorization': 'Bearer {{ env.SERVICE_AUTH }}',
        'X-Bracket-Authorization': 'Bearer {{ env["SERVICE-AUTH"] }}',
        'X-Bracket-Var-Authorization': 'Bearer {{ auth["key-with-dash"] }}',
        'X-Context-Authorization': 'Bearer {{ user_token }}',
      };
      const provider = http({
        headers,
        apiKey: '{{ shared }}',
        url: 'https://api.example.com?api_key={{ auth.key | urlencode }}',
        body: 'prompt={{ prompt }}&client_secret={{ api_token }}',
      });
      const env = { NORMAL_ENV: 'visible' };
      const vars = {
        auth: { visible: 'nested' },
        prompt: 'ordinary input',
        payload: { provider: { apiKey: 'ordinary input' } },
      };
      const visible = { visible: 'kept' };
      const context = { id: 'tenant-a', vars: visible };
      expectSaved(
        {
          providers: [http({ useDefaultApiKey: '{{ shared }}', ...provider.config })],
          env: { ...env, SERVICE_AUTH: 'short', 'SERVICE-AUTH': 'short' },
          defaultTest: { vars: { ...visible, api_token: 'a', shared: 'short' } },
          tests: [
            {
              vars: {
                ...vars,
                api_token: 'b',
                auth: { ...vars.auth, key: 'c', 'key-with-dash': 'd' },
              },
            },
          ],
          redteam: { contexts: [{ ...context, vars: { ...visible, user_token: 'e' } }] },
        },
        {
          providers: [provider],
          env,
          defaultTest: { vars: visible },
          tests: [{ vars }],
          redteam: { contexts: [context] },
        },
      );
    });

    it('removes sources even when rejecting the credential template or redacting URL userinfo', () => {
      const env = { SAFE_SETTING: 'visible' };
      const headers = {
        Authorization: "Bearer {{ env.SERVICE_AUTH | default('') }}",
        'X-Bare-Authorization': "Bearer {{ bare_password | default('') }}",
      };
      expectSaved(
        {
          env: { ...env, SERVICE_AUTH: 'top' },
          providers: [
            { ...http({ headers }), env: { ...env, SERVICE_AUTH: 'local' } },
            'https://svc:{{ basic_password }}@api.example.test/v1',
          ],
          tests: [
            { vars: { basic_password: 'password', bare_password: 'short', visible: 'kept' } },
          ],
        },
        {
          env,
          providers: [{ ...http({ headers: {} }), env }, 'https://[REDACTED]@api.example.test/v1'],
          tests: [{ vars: { visible: 'kept' } }],
        },
      );
    });

    it('drops named and templated credential sources from provider and root environments', () => {
      const config = {
        apiKeyEnvar: 'SERVICE_AUTH',
        apiBearerTokenEnvar: 'BEARER_AUTH',
        endpoint: 'https://example.com',
        headers: { Authorization: 'Bearer {{ env.TPL }}', 'X-Region': '{{ env.REGION }}' },
      };
      const env = { REGION: 'us-east-1', NORMAL_ENV: 'visible' };
      const sources = { SERVICE_AUTH: 'watson', BEARER_AUTH: 'bearer', TPL: 'template' };
      const provider = { id: 'watsonx', config, env };
      expectSaved(
        { env: { ...env, ...sources }, providers: [{ ...provider, env: { ...env, ...sources } }] },
        { env, providers: [provider] },
      );
    });

    it('removes the gateway credential selected by a custom environment name', () => {
      const provider = {
        id: 'cloudflare-gateway:openai:gpt-4o',
        config: { cfAigTokenEnvar: 'PROJECT_AUTH' },
        env: { PROJECT_AUTH: 'provider-value', REGION: 'east' },
      };
      const env = { PROJECT_AUTH: 'root-value', REGION: 'west' };
      useStore.getState().setConfig({
        providers: [structuredClone(provider)],
        env: { ...env },
      } as Partial<UnifiedConfig>);
      expect(useStore.getState().getTestSuite()).toMatchObject({ providers: [provider], env });
      expect(savedConfig().env).toEqual({ REGION: 'west' });
      expect(savedConfig().providers[0].env).toEqual({ REGION: 'east' });
      expect(savedConfig().providers[0].config).toEqual(provider.config);
      expect(localStorage.getItem('promptfoo')).not.toMatch(/provider-value|root-value/);
    });

    it('drops malformed selectors and never exempts selector names in HTTP data', () => {
      expectSavedHttp(
        {
          cfAigTokenEnvar: 'Bearer inline-secret',
          apiKeyEnvar: { value: 'inline-secret' },
          apiBearerTokenEnvar: 'a'.repeat(64),
          headers: { apiKeyEnvar: 'inline_secret' },
          body: { cfAigTokenEnvar: 'inline_secret' },
        },
        { headers: {}, body: {} },
      );
    });

    it('redacts URL credentials in provider strings, command-line options and sharing links', () => {
      function suite(url: string) {
        return {
          providers: [url, http({ url: url + '&max_tokens=128' })],
          commandLineOptions: { grader: url, providers: [url, 'openai:gpt-4o-mini'] },
          sharing: { apiBaseUrl: url, appBaseUrl: url.replace('api.example', 'app.example') },
        };
      }
      expectSaved(suite(gateway), suite(savedGateway));
    });

    it('preserves templated URL credentials, path variables and ordinary text with token-like bytes', () => {
      const template = 'https://{{ username }}:{{ password }}@api.example/{{ model }}';
      const label = 'literal example /sk-zyxwvutsrqponmlkjihgfedcba0987654321 is not a URL';
      function providers(login: string, query: string, path: string) {
        return [
          template,
          `https://${login}@api.example/{{ model }}`,
          http({
            url: `https://api.example/{{ path }}?x-api-key=${query}&api_key={{ api_token }}&region=us`,
          }),
          http({ url: `https://hooks.example.test/services/T/B/${path}`, label }),
        ];
      }
      expectSaved(
        { providers: providers('user:private', 'secret', token) },
        { providers: providers('[REDACTED]', '[REDACTED]', '[REDACTED]') },
      );
    });

    it('redacts opaque Slack and Discord webhook tokens and keeps ordinary paths', () => {
      function suite(value: string) {
        const slack = `https://hooks.slack.com/services/T000/B000/${value}`;
        return {
          providers: [
            slack,
            `webhook:https://discord.com/api/webhooks/1234/${value}`,
            'https://api.example.test/services/T000/B000/ordinary-path',
          ],
          defaultTest: { assert: [{ type: 'webhook', value: slack }] },
        };
      }
      expectSaved(suite('opaque-value'), suite('[REDACTED]'));
    });

    it('redacts SAS signatures in file references including legacy prompt keys and CLI vars', () => {
      function files(sig: string) {
        const url = (file: string) =>
          'az://account/container/' + file + '?sp=r&sig=' + sig + '&se=2026-06-01';
        return {
          prompts: [url('prompts.txt')],
          tests: [url('tests.yaml'), { vars: { prompt: 'visible' } }],
          scenarios: [url('scenarios.yaml')],
          commandLineOptions: { vars: url('tests.csv') },
        };
      }
      const input = files('secret');
      const saved = files('%5BREDACTED%5D');
      expectSaved(input, saved);
      const map = (key: string) => ({
        prompts: { [key]: 'secret-file', 'plain.txt': 'plain-file' },
      });
      expectSaved(map(input.prompts[0]), map(saved.prompts[0]));
    });

    it('launches with tracing credentials and restores the safe reader and forwarder from legacy storage', async () => {
      const reader = {
        id: 'tempo' as const,
        endpoint: 'https://tempo.example.com/team-west',
        timeout: 5000,
        auth: { username: 'reader' },
        headers: { 'X-Scope-OrgID': 'tenant-a' },
      };
      const forward = {
        enabled: true,
        endpoint: savedGateway,
        headers: {
          'X-Service': 'visible',
          'X-Forwarded-Authorization': 'Bearer {{ otlp_token | trim }}',
          ...publicHeaders,
        },
      };
      const saved = { enabled: true, queryDelay: 1250, provider: reader, forwarding: forward };
      const tracing = {
        ...saved,
        provider: {
          ...reader,
          auth: { username: 'reader', password: 'private', token: 'secret' },
          headers: {
            ...reader.headers,
            Authorization: 'Bearer secret',
            'X-Api-Key': 'secret',
            'X-Honeycomb-Team': 'secret',
            'X-Tempo-Reader': 'short',
          },
        },
        forwarding: {
          ...forward,
          endpoint: gateway,
          headers: { ...forward.headers, ...privateHeaders, 'X-Auth': 'secret' },
        },
      };
      useStore.getState().updateConfig({ tracing: structuredClone(tracing) });
      expect(useStore.getState().getTestSuite().tracing).toEqual(tracing);
      expect(savedConfig().tracing).toEqual(saved);
      const forwardingOnly = { enabled: true, forwarding: tracing.forwarding };
      expectSaved({ tracing: forwardingOnly }, { tracing: { enabled: true, forwarding: forward } });
      await rehydrateLegacy({ tracing });
      expect(useStore.getState().getTestSuite().tracing).toEqual(saved);
      expect(savedConfig().tracing).toEqual(saved);
    });

    it('retains tracing templates and drops their referenced environment values', () => {
      const tracing = {
        enabled: true,
        provider: {
          id: 'tempo',
          endpoint: 'https://tempo.example.com',
          auth: { token: '{{ env.TEMPO_VALUE }}' },
          headers: {
            Authorization: 'Bearer {{ env.TEMPO_HEADER | trim }}',
            'X-Tempo-Reader': '{{ env.TEMPO_CUSTOM_READER }}',
            'X-Scope-OrgID': 'tenant-a',
          },
        },
      };
      const env = { REGION: 'us-west-2' };
      expectSaved(
        {
          tracing,
          env: { ...env, TEMPO_VALUE: 'a', TEMPO_HEADER: 'b', TEMPO_CUSTOM_READER: 'tiny' },
        },
        { tracing, env },
      );
    });

    it('removes login, query, fragment and token-shaped path segments from a stored trace endpoint', () => {
      const provider = (endpoint: string) => ({
        tracing: { enabled: true, provider: { id: 'tempo', endpoint } },
      });
      const credentials = [
        'token-privateTenantCredential123',
        '2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
        '2e163f4d28e24f84b6d205e13058d6aa',
      ];
      expectSaved(
        provider(
          'https://reader:secret@tempo.example.com/tempo/' +
            credentials.join('/') +
            '/traces?token=secret&opaque=secret#token=secret',
        ),
        provider(
          'https://tempo.example.com/tempo/%5BREDACTED%5D/%5BREDACTED%5D/%5BREDACTED%5D/traces',
        ),
      );
    });

    it('keeps a provider-map identifier while removing query and nested body credentials', () => {
      function suite(config: Record<string, unknown>) {
        return { providers: [{ 'token-counter': http(config) }] };
      }
      expectSaved(
        suite({
          queryParams: { sig: 'a', pwd: 'b', region: 'us' },
          body: { auth: 'c', pwd: 'd', nested: { auth: 'e' }, prompt: 'visible' },
        }),
        suite({ queryParams: { region: 'us' }, body: { nested: {}, prompt: 'visible' } }),
      );
    });

    it('redacts typed credentials and recognizable values inside form and JSON strings', () => {
      expectSavedHttp(
        { body: 'client_secret=secret&pwd=password&grant_type=client_credentials' },
        { body: 'client_secret=[REDACTED]&pwd=[REDACTED]&grant_type=client_credentials' },
      );
      const body = JSON.stringify({
        api_key: 'a',
        prompt: 'hello',
        payload: token,
        database: gateway,
      });
      const providers = [http({ body })];
      useStore.getState().setConfig({ providers: structuredClone(providers) });
      expect(useStore.getState().getTestSuite().providers).toEqual(providers);
      expect(JSON.parse(savedConfig().providers[0].config.body)).toEqual({
        prompt: 'hello',
        payload: '[REDACTED]',
        database: savedGateway,
      });
    });

    it('removes credentials from a raw request line, headers and JSON body', () => {
      function request(credential: string, authorization: string, body: string) {
        return [
          `POST /{{ path }}?api_key=${credential} HTTP/1.1`,
          'Host: api.example.com',
          `Authorization: ${authorization}`,
          `X-Api-Key: ${credential}`,
          `X-Client-Secret: ${credential}`,
          `X-Session-Token: ${credential}`,
          `Cookie: ${credential}`,
          'Content-Type: application/json',
          '',
          body,
        ].join('\r\n');
      }
      expectSavedHttp(
        {
          request: request(
            'raw-secret',
            'Bearer value',
            '{"prompt":"{{message}}","api_key":"secret"}',
          ),
        },
        { request: request('[REDACTED]', '[REDACTED]', '{"prompt":"{{message}}"}') },
      );
    });

    it('keeps template references in raw requests and removes literals and embedded defaults', () => {
      const auth = { type: 'bearer', token: '{{ api_token | trim }}' };
      const headers = { Authorization: 'Bearer {{ env.API_TOKEN | trim }}' };
      function request(key: string) {
        return [
          'POST /v1?api_key={{ api_token | urlencode }} HTTP/1.1',
          'Authorization: Bearer {{ env.API_TOKEN | trim }}',
          '',
          'client_secret={{ client_secret }}&api_key=' + key,
        ].join('\r\n');
      }
      expectSavedHttp(
        {
          auth: {
            ...auth,
            clientSecret: 'secret',
            password: '{{ api_token | default("embedded-secret") }}',
          },
          headers: { ...headers, 'X-API-Key': 'literal' },
          request: request('literal'),
        },
        { auth, headers, request: request('[REDACTED]') },
      );
    });

    it('redacts a literal embedded in the authorization template of a header-only request', () => {
      const request = 'GET /profile HTTP/1.1\r\nHost: example.test\r\nAuthorization: ';
      expectSavedHttp(
        { request: request + 'Bearer {{ key ~ "inline-secret" }}' },
        { request: request + '[REDACTED]' },
      );
    });

    it('omits sensitive multipart field values and retains templates, files and ordinary fields', () => {
      const field = (name: string, value?: string) => ({ kind: 'field', name, value });
      const ordinary = [
        field('api_key', '{{ multipart_api_key }}'),
        field('prompt', '{{message}}'),
        { kind: 'file', name: 'document', source: { type: 'path', path: '/tmp/doc.pdf' } },
      ];
      expectSavedHttp(
        {
          body: {
            parts: [
              field('api_key', 'secret'),
              field('authorization', 'secret'),
              field('auth', 'secret'),
              field('metadata', '{"api_key":"a","prompt":"visible metadata"}'),
              field('payload', token),
              ...ordinary,
            ],
          },
        },
        {
          body: {
            parts: [
              field('api_key'),
              field('authorization'),
              field('auth'),
              field('metadata', '{"prompt":"visible metadata"}'),
              field('payload', '[REDACTED]'),
              ...ordinary,
            ],
          },
        },
      );
    });

    it('redacts raw multipart bodies using quoted and unquoted names without losing their boundaries', () => {
      function request(key: string, path: string, url: string, metadata: string) {
        const part = (name: string, value: string) => [
          '--data',
          'Content-Disposition: form-data; name=' + name,
          '',
          value,
        ];
        return [
          'POST /services/T/B/' + path + ' HTTP/1.1',
          'Host: hooks.example.test',
          'Content-Type: multipart/form-data; boundary=data',
          '',
          ...part('"api_key"', key),
          ...part('pwd', key),
          ...part('"payload"', path),
          ...part('"endpoint"', url),
          ...part('"metadata"', metadata),
          ...part('"prompt"', 'visible multipart prompt'),
          '--data--',
        ].join('\r\n');
      }
      expectSavedHttp(
        {
          request: request(
            'secret',
            token,
            'https://user:password@api.example/submit',
            '{"api_key":"secret","prompt":"visible"}',
          ),
        },
        { request: request('[REDACTED]', '[REDACTED]', '[REDACTED]', '{"prompt":"visible"}') },
      );
    });

    it('retains public TLS, auth and signing options while stripping inline private material', () => {
      const auth = { type: 'api_key', placement: 'header', keyName: 'X-API-Key' };
      const tls = {
        cert: '-----BEGIN CERTIFICATE-----inline-cert-----END CERTIFICATE-----',
        ca: '-----BEGIN CERTIFICATE-----inline-ca-----END CERTIFICATE-----',
        certPath: '/certs/client.crt',
        caPath: '/certs/ca.crt',
        keyPath: '/certs/client.key',
        pfxPath: '/certs/client.p12',
        jksPath: '/certs/client.jks',
      };
      const signatureAuth = {
        type: 'pfx',
        certContent: 'public cert',
        pfxPath: '/certs/signer.p12',
        signatureAlgorithm: 'SHA256',
        signatureDataTemplate: '{{body}}',
        signatureValidityMs: 300_000,
      };
      expectSavedHttp(
        {
          auth: { ...auth, value: 'key' },
          tls: { ...tls, keyContent: 'a', pfx: 'b', jksContent: 'c', passphrase: 'd' },
          signatureAuth: {
            ...signatureAuth,
            pfxContent: 'e',
            keystoreContent: 'f',
            certificateContent: 'g',
            keyContent: 'h',
            pfxPassword: 'i',
          },
        },
        { auth, tls, signatureAuth },
      );
    });

    it('sanitizes each shared alias and keeps credentials out of storage for cyclic YAML', () => {
      const provider = http({ apiKey: 'cyclic-leak-secret', endpoint: 'https://api.example.com' });
      const safe = http({ endpoint: 'https://api.example.com' });
      expectSaved({ providers: [provider, provider] }, { providers: [safe, safe] });
      provider.config.self = provider;
      useStore.getState().setConfig({ providers: [provider] });
      expect(localStorage.getItem('promptfoo')).not.toContain('cyclic-leak-secret');
    });

    it('preserves model-facing schemas and removes the credentials used to reach an MCP tool', () => {
      const schema = {
        type: 'object',
        properties: {
          api_key: { type: 'string', description: 'User API key' },
          useDefaultApiKey: { type: 'string', description: '{{ ordinary }}' },
          password: { type: 'string' },
          token: { type: 'string' },
          secret: { type: 'string' },
          cert: { type: 'string' },
          authorization: { type: 'string' },
        },
        required: ['api_key', 'password'],
      };
      const fn = { name: 'authenticate_user', parameters: schema };
      const tool = { type: 'function', function: fn };
      const response_format = { type: 'json_schema', json_schema: { name: 'creds', schema } };
      const headers = { 'X-API-Key': '{{ mcp_api_key }}', 'X-Trace-Id': 'visible-tool-trace' };
      const mcp = {
        type: 'mcp',
        server_label: 'private-mcp',
        server_url:
          'https://mcp-user:mcp-password@mcp.example.com/connect?token=mcp-url-secret&api_key={{ mcp_api_key }}',
        headers: { ...headers, Authorization: 'Bearer mcp-header-secret' },
        authorization: 'Bearer xai-mcp-authorization-secret',
      };
      useStore.getState().setConfig({
        env: { LOCAL_SOURCE: 'short', VISIBLE: 'keep' },
        defaultTest: { vars: { ordinary: 'unreferenced content' } },
        providers: [
          {
            id: 'openai:gpt-4o',
            config: structuredClone({
              apiKey: 'tool-test-secret',
              useDefaultApiKey: '{{ env.LOCAL_SOURCE }}',
              tools: [tool, mcp],
              response_format,
              functions: [fn],
            }),
          },
        ],
      });
      const config = savedConfig().providers[0].config;
      expect(savedConfig().env).toEqual({ VISIBLE: 'keep' });
      expect(savedConfig().defaultTest.vars).toEqual({ ordinary: 'unreferenced content' });
      expect(config.useDefaultApiKey).toBeUndefined();
      expect(config.tools[0]).toEqual(tool);
      expect(config.response_format).toEqual(response_format);
      expect(config.functions).toEqual([fn]);
      expect(config.tools[1].server_url).toContain('mcp.example.com/connect');
      expect(config.tools[1].server_url).toContain('api_key={{ mcp_api_key }}');
      expect(config.tools[1].headers).toEqual(headers);
      expect(config.apiKey).toBeUndefined();
      expect(localStorage.getItem('promptfoo')).not.toMatch(/mcp-password|-secret/);
    });

    it('preserves tool declarations inside HTTP bodies while scrubbing tool and MCP credentials', () => {
      const parameters = {
        type: 'object',
        properties: { password: { type: 'string' }, useDefaultApiKey: { type: 'boolean' } },
      };
      const tool = { type: 'function', function: { name: 'login', parameters } };
      const mcp = { type: 'mcp', server_url: 'https://example.test/mcp' };
      expectSavedHttp(
        {
          body: {
            tools: [
              { ...tool, apiKey: 'secret' },
              { ...mcp, authorization: 'secret', headers: privateHeaders },
            ],
            schema: { password: 'secret' },
            parameters: {
              properties: {
                password: 'secret',
                token: { type: 'bearer', value: 'secret' },
                apiKey: { type: 'string', default: 'secret' },
                authorization: { type: 'string', const: 'secret' },
              },
            },
          },
        },
        {
          body: {
            tools: [tool, { ...mcp, headers: publicHeaders }],
            schema: {},
            parameters: { properties: {} },
          },
        },
      );
    });

    it('removes authorization from a draft containing a single MCP tool object', () => {
      const tool = { type: 'mcp', server_label: 'lookup', server_url: 'https://example.test/mcp' };
      const authorized = { ...tool, authorization: 'Bearer inline-secret' };
      const id = 'openai:responses:gpt-5';
      expectSaved(
        { providers: [{ id, config: { tools: authorized } }] },
        { providers: [{ id, config: { tools: tool } }] },
      );
    });
  });

  describe('getTestSuite', () => {
    it('exports the current default test as the author switches between a file and inline defaults', () => {
      const file = 'file://defaults.yaml';
      const inline = {
        options: { provider: 'openai:gpt-4' },
        metadata: { suite: 'test' },
        assert: [{ type: 'equals' as const, value: 'expected' }],
        vars: { foo: 'bar' },
      };
      const { updateConfig, getTestSuite } = useStore.getState();
      updateConfig({ defaultTest: file });
      expect(getTestSuite().defaultTest).toBe(file);
      updateConfig({ defaultTest: inline });
      expect(getTestSuite().defaultTest).toEqual(inline);
      updateConfig({ defaultTest: file });
      expect(getTestSuite().defaultTest).toBe(file);
      updateConfig({ defaultTest: undefined });
      expect(getTestSuite().defaultTest).toBeUndefined();
    });
  });
});
