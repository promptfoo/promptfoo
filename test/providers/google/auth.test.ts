import { copyFileSync } from 'node:fs';

import { GoogleAuth } from 'google-auth-library';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { AIStudioChatProvider } from '../../../src/providers/google/ai.studio';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import { GeminiImageProvider } from '../../../src/providers/google/gemini-image';
import { clearCachedAuth, hasGoogleDefaultCredentials } from '../../../src/providers/google/util';
import { VertexChatProvider } from '../../../src/providers/google/vertex';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { withoutCache } from '../openai/shared';
import { mockGoogleMedia, serviceAccount } from './mediaFixtures';

const { http: send, file, reply, grant } = mockGoogleMedia();
const answer = { candidates: [{ content: { parts: [{ text: 'answer' }] } }] };
const model = 'gemini-2.5-flash';
aroundEach(withoutCache);
beforeEach(() => {
  vi.spyOn(logger, 'warn');
  vi.spyOn(logger, 'debug');
  return mockProcessEnv({ GOOGLE_APPLICATION_CREDENTIALS: undefined });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Google API key selection', () => {
  it('asks for a Studio key and permits Vertex ADC under conflicting mode flags', () => {
    const studio = new AIStudioChatProvider(model, { config: { vertexai: true } });
    const vertex = new VertexChatProvider(model, { config: { vertexai: false } });
    expect(checkProviderApiKeys([studio, vertex])).toEqual(
      new Map([['GOOGLE_API_KEY', ['google:gemini-2.5-flash']]]),
    );
    expect(vertex.id()).toBe('vertex:gemini-2.5-flash');
    expect(new AIStudioChatProvider(model, { id: 'mine' }).id()).toBe('mine');
  });

  const keys = {
    VERTEX_API_KEY: 'vertex',
    GOOGLE_API_KEY: 'google',
    GEMINI_API_KEY: 'gemini',
    PALM_API_KEY: 'palm',
  };
  it.each([
    ['vertex', keys, {}, {}, 'vertex'],
    ['vertex', { GOOGLE_API_KEY: 'google', GEMINI_API_KEY: 'gemini' }, {}, {}, 'google'],
    ['studio', keys, { GEMINI_API_KEY: 'scoped' }, { apiKey: 'explicit' }, 'explicit'],
    ['studio', keys, { GEMINI_API_KEY: 'scoped' }, {}, 'scoped'],
    ['studio', keys, {}, {}, 'google'],
    ['studio', { ...keys, GEMINI_API_KEY: 'google' }, {}, {}, 'google'],
    ['studio', { GEMINI_API_KEY: 'gemini', PALM_API_KEY: 'palm' }, {}, {}, 'gemini'],
    ['studio', { PALM_API_KEY: 'palm' }, {}, {}, 'palm'],
  ] as const)(
    'authenticates %s with ambient=%j, scoped=%j, configured=%j',
    async (service, ambient, env, config, expected) => {
      mockProcessEnv(ambient);
      const Provider = service === 'vertex' ? VertexChatProvider : AIStudioChatProvider;
      const provider = new Provider(model, { config, env });
      reply(answer);
      expect((await provider.callApi('question')).output).toBe('answer');
      const { url, headers } = send.mock.lastCall![0];
      expect(headers.get('x-goog-api-key')).toBe(expected);
      expect(new URL(url).host).toBe(
        service === 'vertex'
          ? 'us-central1-aiplatform.googleapis.com'
          : 'generativelanguage.googleapis.com',
      );
      if (service === 'studio' && expected === 'google') {
        expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('Using GOOGLE_API_KEY'));
      }
    },
  );

  it('rejects a Vertex-only key in Studio before dispatch', async () => {
    mockProcessEnv({ VERTEX_API_KEY: 'vertex' });
    await expect(new AIStudioChatProvider(model).callApi('question')).rejects.toThrow(
      'Google API key is not set',
    );
    expect(send).not.toHaveBeenCalled();
  });
});

it.each([
  [{ VERTEX_PROJECT_ID: 'ambient' }, {}],
  [{ GOOGLE_CLOUD_PROJECT: 'ambient' }, {}],
  [{}, { credentials: 'file://account.json' }],
] as const)(
  'recognizes Vertex authentication at image preflight with ambient=%j and config=%j',
  (ambient, config) => {
    mockProcessEnv(ambient);
    const image = new GeminiImageProvider('gemini-3.1-flash-image', { config });
    expect(image.requiresApiKey()).toBe(false);
  },
);

describe('authentication diagnostics', () => {
  const missingProject = expect.stringContaining('no projectId, credentials, or ADC detected');
  it.each([undefined, ''])('preserves the provider ADC diagnostic mask %j', (adc) => {
    mockProcessEnv({ GOOGLE_APPLICATION_CREDENTIALS: 'ambient.json' });
    new VertexChatProvider(model, { env: { GOOGLE_APPLICATION_CREDENTIALS: adc } });
    if (adc === '') {
      expect(logger.debug).toHaveBeenCalledWith(missingProject);
    } else {
      expect(logger.debug).not.toHaveBeenCalledWith(missingProject);
    }
  });

  it('reports a process Vertex flag overridden by explicit configuration', () => {
    mockProcessEnv({ GOOGLE_GENAI_USE_VERTEXAI: 'true' });
    new AIStudioChatProvider(model);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('GOOGLE_GENAI_USE_VERTEXAI is set but vertexai: false'),
    );
  });

  it.each([
    [undefined, 'process', true],
    ['configured', 'process', false],
    ['provider', 'configured', true],
    ['', 'process', false],
  ] as const)(
    'compares configured project with provider=%s and process=%s',
    (provider, ambient, warns) => {
      mockProcessEnv({ GOOGLE_CLOUD_PROJECT: ambient });
      new VertexChatProvider(model, {
        config: { projectId: 'configured' },
        env: { GOOGLE_CLOUD_PROJECT: provider },
      });
      const conflict = expect.stringContaining('Both GOOGLE_CLOUD_PROJECT and config.projectId');
      if (warns) {
        expect(logger.warn).toHaveBeenCalledWith(conflict);
      } else {
        expect(logger.warn).not.toHaveBeenCalledWith(conflict);
      }
    },
  );

  it.each(['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'])(
    'recognizes scoped %s in missing-project diagnostics',
    (key) => {
      new VertexChatProvider(model, { env: { [key]: 'provider' } });
      expect(logger.debug).not.toHaveBeenCalledWith(missingProject);
    },
  );

  it('diagnoses simultaneous API key and credentials', () => {
    new VertexChatProvider(model, { config: { apiKey: 'key', credentials: '{}' } });
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('Both apiKey and credentials are set'),
    );
  });

  const exclusivity = 'Project/location and API key are mutually exclusive';
  it.each([{ projectId: 'project' }, { region: 'us-east5', strictMutualExclusivity: false }])(
    'warns for a key with %j and rejects it when strict mode is enabled',
    (location) => {
      const config = { apiKey: 'key', ...location };
      new VertexChatProvider(model, { config });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(exclusivity));
      expect(
        () =>
          new VertexChatProvider(model, { config: { ...config, strictMutualExclusivity: true } }),
      ).toThrow(exclusivity);
    },
  );

  it.each([{ apiKey: 'key' }, { projectId: 'project' }])(
    'allows %j with an environment project in strict mode',
    (auth) => {
      new VertexChatProvider(model, {
        config: { ...auth, strictMutualExclusivity: true },
        env: { GOOGLE_CLOUD_PROJECT: 'provider' },
      });
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining(exclusivity));
    },
  );
});

describe('Vertex destination', () => {
  it.each([
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-pro-preview',
    'gemini-3.1-pro-preview-customtools',
    'gemini-3.1-flash-lite',
    'gemini-3-flash-preview',
  ])('sends the key to the global Express endpoint for %s', async (name) => {
    reply(answer);
    const provider = new VertexChatProvider(name, { config: { apiKey: 'key' } });
    expect((await provider.callApi('hi')).output).toBe('answer');
    const [request] = send.mock.calls[0];
    expect(request.url).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/' + name + ':generateContent',
    );
    expect(request.headers.get('x-goog-api-key')).toBe('key');
  });

  it('resolves project and region aliases together ahead of process options without probing ADC', async () => {
    const getClient = vi
      .spyOn(GoogleAuth.prototype, 'getClient')
      .mockRejectedValue(new Error('account unavailable'));
    mockProcessEnv({
      VERTEX_PROJECT_ID: 'ambient',
      GOOGLE_PROJECT_ID: 'ambient-google',
      GOOGLE_CLOUD_PROJECT: 'ambient-cloud',
      VERTEX_REGION: 'us-east1',
      GOOGLE_CLOUD_LOCATION: 'us-west1',
    });
    const cloud = { GOOGLE_CLOUD_PROJECT: 'cloud', GOOGLE_CLOUD_LOCATION: 'europe-west1' };
    const env = { ...cloud, VERTEX_PROJECT_ID: 'scoped', VERTEX_REGION: 'us-east5' };
    const config = { credentials: 'invalid', projectId: 'target', region: 'us-central1' };
    for (const [options, project, region] of [
      [{ config, env }, 'target', 'us-central1'],
      [{ env }, 'scoped', 'us-east5'],
      [{ env: cloud }, 'cloud', 'europe-west1'],
      [{}, 'ambient', 'us-east1'],
    ] as const) {
      const provider = new VertexChatProvider(model, options);
      expect(await provider.getProjectId()).toBe(project);
      expect(provider.getApiHost()).toBe(region + '-aiplatform.googleapis.com');
    }
    mockProcessEnv({ VERTEX_REGION: undefined });
    expect(new VertexChatProvider(model).getRegion()).toBe('us-west1');
    expect(getClient).not.toHaveBeenCalled();
  });
});

describe('optional ADC probes', () => {
  const originalWarn = process.emitWarning;
  const noCredentials = new Error('No ADC');
  const probe = hasGoogleDefaultCredentials;
  const getClient = vi.fn();
  beforeEach(() => {
    GoogleAuthManager.clearCache();
    getClient.mockReset();
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockImplementation(getClient);
    vi.spyOn(GoogleAuth.prototype, 'getProjectId').mockImplementation(async () => 'test-project');
  });
  afterEach(() => {
    GoogleAuthManager.clearCache();
    process.emitWarning = originalWarn;
  });

  it('probes the credential file of the active scope and honors empty overrides', async () => {
    const getClient = vi
      .spyOn(GoogleAuthManager, 'getOAuthClient')
      .mockRejectedValueOnce(new Error('missing file'))
      .mockResolvedValue({ client: {}, projectId: 'scoped-project' });

    const probe = (file: string) =>
      GoogleAuthManager.hasDefaultCredentials({ GOOGLE_APPLICATION_CREDENTIALS: file });
    await expect(probe('missing.json')).resolves.toBe(false);
    await expect(probe('scoped.json')).resolves.toBe(true);
    await expect(probe('')).resolves.toBe(false);
    expect(getClient.mock.calls).toEqual([
      [{ keyFilename: 'missing.json' }],
      [{ keyFilename: 'scoped.json' }],
    ]);
    getClient.mockRestore();
  });

  it('reuses positive and negative discoveries across callers until the cached account is cleared', async () => {
    getClient
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(noCredentials)
      .mockResolvedValueOnce({});
    expect(await Promise.all([probe(), probe()])).toEqual([true, true]);
    expect(await probe()).toBe(true);
    clearCachedAuth();
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(false);
    GoogleAuthManager.clearCache();
    expect(await probe()).toBe(true);
    expect(getClient).toHaveBeenCalledTimes(3);
  });

  it('filters unreachable metadata warnings only during the probe', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const type = 'MetadataLookupWarning';
    const unknown = 'received unexpected error = All promises were rejected code = UNKNOWN';
    const timeout =
      'received unexpected error = connect ETIMEDOUT 169.254.169.254:80 code = ETIMEDOUT';
    const unrelated = Object.assign(new Error('different warning'), { name: type });
    getClient.mockImplementation(() => {
      process.emitWarning(unknown, type);
      process.emitWarning(timeout, type);
      process.emitWarning('different warning', type);
      process.emitWarning(unknown, 'DeprecationWarning');
      process.emitWarning(unrelated);
      throw noCredentials;
    });
    expect(await probe()).toBe(false);
    expect(emit.mock.calls).toEqual([
      ['different warning', type],
      [unknown, 'DeprecationWarning'],
      [unrelated],
    ]);
    expect(process.emitWarning).toBe(emit);
  });

  it('preserves a replacement warning handler installed during discovery', async () => {
    const replacement = vi.fn();
    getClient.mockImplementation(() => {
      process.emitWarning = replacement;
      throw noCredentials;
    });
    expect(await probe()).toBe(false);
    expect(process.emitWarning).toBe(replacement);
  });

  it.each(['older first', 'newer first'])(
    'keeps the newer result and restores warnings after both probes finish (%s)',
    async (order) => {
      const started = createDeferred<void>();
      const older = createDeferred<void>();
      const newer = createDeferred<object>();
      getClient
        .mockImplementationOnce(async () => {
          started.resolve();
          await older.promise;
          throw noCredentials;
        })
        .mockReturnValueOnce(newer.promise);

      const first = probe();
      await started.promise;
      GoogleAuthManager.clearCache();
      const second = probe();
      try {
        if (order === 'older first') {
          older.resolve();
          expect(await first).toBe(false);
          expect(process.emitWarning).not.toBe(originalWarn);
          newer.resolve({});
          expect(await second).toBe(true);
        } else {
          newer.resolve({});
          expect(await second).toBe(true);
          expect(process.emitWarning).not.toBe(originalWarn);
          older.resolve();
          expect(await first).toBe(false);
        }
        expect(process.emitWarning).toBe(originalWarn);
        expect(await probe()).toBe(true);
        expect(getClient).toHaveBeenCalledTimes(2);
      } finally {
        older.resolve();
        newer.resolve({});
        await Promise.allSettled([first, second]);
      }
    },
  );
});

describe('OAuth account selection', () => {
  it('authenticates with each selected account and falls back to the SDK project for Studio-only keys', async () => {
    mockProcessEnv({
      GOOGLE_APPLICATION_CREDENTIALS: file('detected'),
      GEMINI_API_KEY: 'gemini',
      PALM_API_KEY: 'palm',
    });
    const inline = serviceAccount('inline');
    const textFile = file('owner') + '.txt';
    copyFileSync(file('owner'), textFile);
    for (const [config, project, account] of [
      [{}, 'detected', 'detected'],
      [{ keyFilename: file('owner') }, 'owner', 'owner'],
      [{ projectId: 'target', credentials: JSON.stringify(inline) }, 'target', 'inline'],
      [{ projectId: 'target', credentials: 'file://' + file('owner') }, 'target', 'owner'],
      [{ projectId: 'target', credentials: 'file://' + textFile }, 'target', 'owner'],
      [{ projectId: 'target', credentials: inline as unknown as string }, 'target', 'inline'],
    ] as const) {
      reply(answer);
      const provider = new VertexChatProvider(model, { config });
      expect((await provider.callApi('question')).output).toBe('answer');
      const request = send.mock.lastCall![0];
      const email = account + '@fixture.invalid';
      expect(request.url).toContain(
        'https://aiplatform.googleapis.com/v1/projects/' + project + '/locations/global/',
      );
      expect(request.headers.get('authorization')).toBe('Bearer ' + email);
      expect(request.headers.has('x-goog-api-key')).toBe(false);
      expect(grant.mock.lastCall![0].iss).toBe(email);
    }
  });

  it('preserves explicit client options and domain precedence for inline credentials', async () => {
    mockProcessEnv({ GOOGLE_CLOUD_PROJECT: 'target' });
    const credentials = JSON.stringify({
      ...serviceAccount('inline'),
      universe_domain: 'credential.invalid',
    });
    const clientOptions = Object.freeze({
      universe_domain: 'nested.invalid',
      eagerRefreshThresholdMillis: 12_000,
    });
    const { client } = await GoogleAuthManager.getOAuthClient({
      credentials,
      googleAuthOptions: { clientOptions, universeDomain: 'configured.invalid' },
    });
    expect(client.universeDomain).toBe('configured.invalid');
    expect(client.eagerRefreshThresholdMillis).toBe(12_000);

    const nested = await GoogleAuthManager.getOAuthClient({
      credentials,
      googleAuthOptions: { clientOptions },
    });
    expect(nested.client.universeDomain).toBe('nested.invalid');
    const legacy = await GoogleAuthManager.getOAuthClient({
      credentials: JSON.stringify({ ...serviceAccount('inline'), type: undefined }),
      googleAuthOptions: { universeDomain: 'configured.invalid' },
    });
    expect(legacy.client.universeDomain).toBe('configured.invalid');
    const fallback = await GoogleAuthManager.getOAuthClient(credentials);
    expect(fallback.client.universeDomain).toBe('credential.invalid');
    expect(grant).not.toHaveBeenCalled();
  });

  it('keeps client options from replacing other inline credential sources', async () => {
    mockProcessEnv({ GOOGLE_CLOUD_PROJECT: 'target' });
    const credentials = JSON.stringify({
      type: 'authorized_user',
      client_id: 'synthetic-client',
      client_secret: 'synthetic-secret',
      refresh_token: 'synthetic-refresh',
    });
    const { client } = await GoogleAuthManager.getOAuthClient({
      credentials,
      googleAuthOptions: { clientOptions: { universeDomain: 'other.invalid' } },
    });
    expect(client.universeDomain).toBe('googleapis.com');
    expect(grant).not.toHaveBeenCalled();
  });

  it('rejects delegation outside the default universe before requesting a token', async () => {
    mockProcessEnv({ GOOGLE_CLOUD_PROJECT: 'target' });
    const { client } = await GoogleAuthManager.getOAuthClient({
      credentials: JSON.stringify(serviceAccount('inline')),
      googleAuthOptions: {
        universeDomain: 'configured.invalid',
        clientOptions: { subject: 'delegate@fixture.invalid' },
      },
    });
    await expect(client.getAccessToken()).rejects.toThrow(/domain-wide delegation/i);
    expect(grant).not.toHaveBeenCalled();
  });

  it('returns the legacy inline client even when project identification fails', async () => {
    vi.spyOn(GoogleAuth.prototype, 'getProjectId').mockRejectedValue(new Error('no project'));
    const credentials = JSON.stringify(serviceAccount('inline'));
    const { client } = await GoogleAuthManager.getOAuthClient(credentials);
    expect(client.email).toBe('inline@fixture.invalid');
    expect(await new VertexChatProvider(model, { config: { credentials } }).getProjectId()).toBe(
      '',
    );
  });

  it('identifies a missing credential file before obtaining a token', async () => {
    const credentials = 'file://' + file('owner') + '.missing';
    await expect(GoogleAuthManager.getOAuthClient(credentials)).rejects.toThrow(
      /Failed to load credentials from file.*owner\.json\.missing/,
    );
    expect(grant).not.toHaveBeenCalled();
  });
});
