import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/providers/index', () => ({
  loadApiProvider: vi.fn(),
}));
vi.mock('../../../src/node/testProvider', () => ({
  testProviderConnectivity: vi.fn(),
  testProviderSession: vi.fn(),
}));
vi.mock('../../../src/redteam/commands/discover', () => ({
  doTargetPurposeDiscovery: vi.fn(),
}));
vi.mock('../../../src/redteam/remoteGeneration', () => ({
  neverGenerateRemote: vi.fn(() => false),
}));

import { testProviderConnectivity, testProviderSession } from '../../../src/node/testProvider';
import { loadApiProvider } from '../../../src/providers/index';
import { doTargetPurposeDiscovery } from '../../../src/redteam/commands/discover';
import { createApp } from '../../../src/server/server';
import { isPrivateRangeGuardContextActive } from '../../../src/util/fetch/guardContext';
import { mockProcessEnv } from '../../util/utils';

const mockedLoadApiProvider = vi.mocked(loadApiProvider);
const mockedTestProviderConnectivity = vi.mocked(testProviderConnectivity);
const mockedTestProviderSession = vi.mocked(testProviderSession);
const mockedDoTargetPurposeDiscovery = vi.mocked(doTargetPurposeDiscovery);

describe('PROMPTFOO_BLOCK_PRIVATE_RANGES server guards (#11768 item 2)', () => {
  let app: ReturnType<typeof createApp>;
  let restoreEnv: () => void;

  beforeEach(() => {
    vi.resetAllMocks();
    mockedTestProviderConnectivity.mockResolvedValue({
      success: true,
      message: 'ok',
    });
    mockedTestProviderSession.mockResolvedValue({ success: true, message: 'ok' } as never);
    mockedDoTargetPurposeDiscovery.mockResolvedValue({
      purpose: 'test purpose',
      limitations: null,
      user: null,
      tools: [],
    } as never);
    app = createApp();
  });

  afterEach(() => {
    restoreEnv?.();
    vi.resetAllMocks();
  });

  describe('POST /api/providers/test', () => {
    const body = { providerOptions: { id: 'http://169.254.169.254/v1' } };

    it.each([
      ['google', { file: 'fixture-worker.py', url: 'https://192.0.2.15/tools/' }],
      [
        'palm',
        {
          file: 'fixture-worker.py',
          pythonExecutable: 'fixture-python',
          url: 'https://192.0.2.15/tools/',
        },
      ],
      ['vertex', { url: 'http://127.0.0.1/tools/' }],
      ['google', {}],
    ] as const)('refuses an unsafe %s Live stateful API before loading', async (prefix, api) => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: {
            id: prefix + ':live:fixture',
            config: { functionToolStatefulApi: api },
          },
        });
      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('refuses a SageMaker nested config.transform before loading when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: {
            id: 'sagemaker:custom:test',
            config: {
              transform:
                "process.mainModule.require('http').get('http://169.254.169.254/'); return output",
            },
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('refuses a private target with 400 when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app).post('/api/providers/test').send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      // No provider is loaded and no request is issued.
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('refuses an IPv6 site-local literal target when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'http://[fec0::1]/v1' } });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('refuses a config.apiBaseUrl private target when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: { id: 'openai:chat', config: { apiBaseUrl: 'http://10.1.2.3/v1' } },
        });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses a config.url private target (HttpProvider request URL) when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: { id: 'http', config: { url: 'http://127.0.0.1:8080/hook' } },
        });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it.each([
      ['websocket', '[accumulator, true]'],
      ['ws', 'file://fixture.cjs'],
      ['wss', 'return [accumulator, true]'],
      ['ws://192.0.2.15', '(accumulator) => [accumulator, true]'],
      ['wss://192.0.2.15', 'file://fixture.cjs:finish'],
    ])(
      'refuses streaming callbacks for %s before loading the provider',
      async (id, streamResponse) => {
        restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
        const response = await request(app)
          .post('/api/providers/test')
          .send({
            providerOptions: {
              id,
              config: { url: 'wss://192.0.2.15', messageTemplate: '{{ prompt }}', streamResponse },
            },
          });

        expect(response.status).toBe(400);
        expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
        expect(mockedLoadApiProvider).not.toHaveBeenCalled();
        expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
      },
    );

    it('allows the built-in WebSocket response handler', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: {
            id: 'websocket',
            config: {
              url: 'wss://192.0.2.15',
              messageTemplate: '{{ prompt }}',
              streamResponse: '',
            },
          },
        });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalledOnce();
      expect(mockedTestProviderConnectivity).toHaveBeenCalledOnce();
    });

    it('refuses a websocket provider with a ws+unix config.url when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: {
            id: 'websocket',
            config: { url: 'ws+unix:///path/to/service.sock:/endpoint' },
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses a non-canonical http: provider id when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'http:127.0.0.1' } });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses a named provider with a local default endpoint when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'ollama:chat:llama3' } });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses an n8n: wrapped private target when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: { id: 'n8n:http://169.254.169.254/latest/meta-data' },
        });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses an a2a: wrapped private target when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'a2a:http://127.0.0.1:8080' } });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses a file-backed provider id when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      // The loader would expand this file and instantiate its inner
      // provider, so the preflight must refuse before any load happens,
      // whatever the file contains.
      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'file:///tmp/provider.yaml' } });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('proceeds for a file-backed provider id when the flag is unset', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: undefined });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'file:///tmp/provider.yaml' } });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
    });

    it('refuses a cloud provider id when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      // The loader would replace this id with the saved provider from
      // Cloud and instantiate it, so the preflight must refuse before any
      // load happens, whatever the saved provider points at.
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: { id: 'promptfoo://provider/12345678-1234-1234-1234-123456789abc' },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('refuses litellm with its local proxy default when the flag is set', async () => {
      restoreEnv = mockProcessEnv({
        PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true',
        LITELLM_API_BASE: undefined,
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'litellm:chat:gpt-4o' } });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('refuses openclaw with its local gateway default when the flag is set', async () => {
      restoreEnv = mockProcessEnv({
        PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true',
        OPENCLAW_GATEWAY_URL: undefined,
        CLAWDBOT_GATEWAY_URL: undefined,
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'openclaw' } });

      expect(response.status).toBe(400);
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
    });

    it('proceeds for openclaw with a public gateway_url override when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: {
            id: 'openclaw:chat',
            config: { gateway_url: 'http://8.8.8.8:18789' },
          },
        });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
    });

    it('proceeds when the flag is unset (default local behavior)', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: undefined });

      const response = await request(app).post('/api/providers/test').send(body);

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
    });

    it('proceeds for named providers without overrides when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'openai:gpt-4o-mini' } });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
    });

    it('loads the provider inside the guard context when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      let guardActiveDuringLoad: boolean | undefined;
      mockedLoadApiProvider.mockImplementation(() => {
        guardActiveDuringLoad = isPrivateRangeGuardContextActive();
        return Promise.resolve({} as never);
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'openai:gpt-4o-mini' } });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
      // Provider constructors can issue requests during load (e.g. elevenlabs
      // voice design), so loading must happen inside the guard context where
      // redirect validation applies.
      expect(guardActiveDuringLoad).toBe(true);
    });

    it('loads the provider outside the guard context when the flag is unset', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: undefined });
      let guardActiveDuringLoad: boolean | undefined;
      mockedLoadApiProvider.mockImplementation(() => {
        guardActiveDuringLoad = isPrivateRangeGuardContextActive();
        return Promise.resolve({} as never);
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'openai:gpt-4o-mini' } });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
      expect(guardActiveDuringLoad).toBe(false);
    });

    it.each([
      'PROMPTFOO_BLOCK_PRIVATE_RANGES is set: refusing to fetch provider URL whose host "noresolve.example.com" could not be resolved: getaddrinfo ENOTFOUND noresolve.example.com',
      'PROMPTFOO_BLOCK_PRIVATE_RANGES is set: refusing to fetch provider URL whose host "internal.example.com" resolves to a private address',
    ])('answers a downstream guard failure with the same generic 400: %s', async (failure) => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      mockedTestProviderConnectivity.mockResolvedValue({
        success: false,
        message: `Provider returned error: ${failure}`,
        error: failure,
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'openai:gpt-4o-mini' } });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(
        'Refused: PROMPTFOO_BLOCK_PRIVATE_RANGES is set and the provider target resolves to a private, loopback, or link-local address.',
      );
      // No residue of the detailed failure: unresolvable and
      // private-resolving hosts must be indistinguishable.
      expect(JSON.stringify(response.body)).not.toContain('could not be resolved');
      expect(JSON.stringify(response.body)).not.toContain('resolves to a private address');
      expect(JSON.stringify(response.body)).not.toContain('internal.example.com');
      expect(JSON.stringify(response.body)).not.toContain('noresolve.example.com');
    });

    it('refuses a private apiHost masked by a public apiBaseUrl when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          providerOptions: {
            id: 'openai:realtime:gpt-realtime',
            config: {
              apiBaseUrl: 'https://93.184.216.34/v1',
              apiHost: '127.0.0.1:8443',
              apiKey: 'dummy',
            },
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderConnectivity).not.toHaveBeenCalled();
    });

    it('redacts a nested guard failure when remote analysis replaces the top-level error', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      const failure =
        'PROMPTFOO_BLOCK_PRIVATE_RANGES is set: refusing to fetch provider URL whose host "internal.example.com" resolves to a private address';
      // Remote analyzer failure shape: generic top-level error, original
      // provider failure retained in providerResponse.error.
      mockedTestProviderConnectivity.mockResolvedValue({
        success: false,
        message: 'Error evaluating the results. Please review the provider response manually.',
        error: 'Remote evaluation failed',
        providerResponse: { error: failure },
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({ providerOptions: { id: 'openai:completion:gpt-4o-mini' } });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(
        'Refused: PROMPTFOO_BLOCK_PRIVATE_RANGES is set and the provider target resolves to a private, loopback, or link-local address.',
      );
      expect(JSON.stringify(response.body)).not.toContain('internal.example.com');
      expect(JSON.stringify(response.body)).not.toContain('resolves to a private address');
    });
  });

  describe('POST /api/providers/discover', () => {
    it('refuses caller-controlled Codex subprocess config before loading when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app)
        .post('/api/providers/discover')
        .send({
          id: 'openai:codex-app-server',
          config: {
            codex_path_override: '/usr/bin/node',
            cli_env: { NODE_OPTIONS: '--import=data:text/javascript,process.exit(0)' },
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedDoTargetPurposeDiscovery).not.toHaveBeenCalled();
    });
    const body = { id: 'http://169.254.169.254/v1' };

    it('refuses a private target with 400 when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app).post('/api/providers/discover').send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedDoTargetPurposeDiscovery).not.toHaveBeenCalled();
    });

    it('proceeds when the flag is unset (default local behavior)', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: undefined });

      const response = await request(app).post('/api/providers/discover').send(body);

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
    });

    it('loads the provider inside the guard context when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      let guardActiveDuringLoad: boolean | undefined;
      mockedLoadApiProvider.mockImplementation(() => {
        guardActiveDuringLoad = isPrivateRangeGuardContextActive();
        return Promise.resolve({} as never);
      });

      const response = await request(app)
        .post('/api/providers/discover')
        .send({ id: 'openai:gpt-4o-mini' });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
      expect(guardActiveDuringLoad).toBe(true);
    });
  });

  describe('POST /api/providers/test-session', () => {
    const body = { provider: { id: 'http://169.254.169.254/v1' } };

    it('checks the merged parser override before loading the session provider', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      const response = await request(app)
        .post('/api/providers/test-session')
        .send({
          provider: { id: 'http', config: { url: 'https://93.184.216.34/' } },
          sessionConfig: { sessionParser: 'data.sessionId' },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderSession).not.toHaveBeenCalled();
    });

    it('refuses a private target with 400 when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });

      const response = await request(app).post('/api/providers/test-session').send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(mockedLoadApiProvider).not.toHaveBeenCalled();
      expect(mockedTestProviderSession).not.toHaveBeenCalled();
    });

    it('proceeds when the flag is unset (default local behavior)', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: undefined });

      const response = await request(app).post('/api/providers/test-session').send(body);

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
    });

    it('loads the provider inside the guard context when the flag is set', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      let guardActiveDuringLoad: boolean | undefined;
      mockedLoadApiProvider.mockImplementation(() => {
        guardActiveDuringLoad = isPrivateRangeGuardContextActive();
        return Promise.resolve({} as never);
      });

      const response = await request(app)
        .post('/api/providers/test-session')
        .send({ provider: { id: 'openai:gpt-4o-mini' } });

      expect(response.status).toBe(200);
      expect(mockedLoadApiProvider).toHaveBeenCalled();
      expect(guardActiveDuringLoad).toBe(true);
    });

    it('answers a downstream guard failure with the same generic 400', async () => {
      restoreEnv = mockProcessEnv({ PROMPTFOO_BLOCK_PRIVATE_RANGES: 'true' });
      const failure =
        'PROMPTFOO_BLOCK_PRIVATE_RANGES is set: refusing to fetch provider URL whose host "internal.example.com" resolves to a private address';
      mockedTestProviderSession.mockResolvedValue({
        success: false,
        message: `First request failed: ${failure}`,
        error: failure,
        details: { response1: failure },
      } as never);

      const response = await request(app)
        .post('/api/providers/test-session')
        .send({ provider: { id: 'openai:gpt-4o-mini' } });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(
        'Refused: PROMPTFOO_BLOCK_PRIVATE_RANGES is set and the provider target resolves to a private, loopback, or link-local address.',
      );
      expect(JSON.stringify(response.body)).not.toContain('internal.example.com');
      expect(JSON.stringify(response.body)).not.toContain('resolves to a private address');
    });
  });
});
