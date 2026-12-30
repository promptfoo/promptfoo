import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { AwsBedrockCompletionProvider } from '../../../src/providers/bedrock';
import { AwsBedrockAgentsProvider } from '../../../src/providers/bedrock/agents';
import { AwsBedrockConverseProvider } from '../../../src/providers/bedrock/converse';
import { AwsBedrockKnowledgeBaseProvider } from '../../../src/providers/bedrock/knowledgeBase';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

const model = 'amazon.nova-lite-v1:0';
const agentId = 'AGENT12345';
const providers = {
  InvokeModel: () => new AwsBedrockCompletionProvider(model),
  Converse: () => new AwsBedrockConverseProvider(model),
  InvokeAgent: () =>
    new AwsBedrockAgentsProvider(agentId, { config: { agentId, agentAliasId: 'ALIAS12345' } }),
  RetrieveAndGenerate: () =>
    new AwsBedrockKnowledgeBaseProvider(model, { config: { knowledgeBaseId: 'KB12345678' } }),
};

let directory: string;
let restoreEnv: () => void;

beforeEach(async () => {
  directory = createTempDir('bedrock-cache-');
  const credentialsFile = path.join(directory, 'credentials');
  restoreEnv = mockProcessEnv(
    {
      AWS_REGION: 'us-east-1',
      AWS_SHARED_CREDENTIALS_FILE: credentialsFile,
      AWS_CONFIG_FILE: path.join(directory, 'config'),
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_BEDROCK_MAX_RETRIES: '1',
    },
    { clearPrefixes: ['AWS_'] },
  );
  const profiles = [
    ['default', 'A'],
    ['A', 'A'],
    ['B', 'B'],
  ].map(
    ([profile, id]) =>
      `[${profile}]\naws_access_key_id=TEST${id}\naws_secret_access_key=secret${id}\n`,
  );
  await writeFile(credentialsFile, profiles.join('\n'));
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv();
  removeTempDir(directory);
});

function selectIdentity(source: string, id: string) {
  mockProcessEnv(
    source === 'process credentials'
      ? { AWS_ACCESS_KEY_ID: `TEST${id}`, AWS_SECRET_ACCESS_KEY: `secret${id}` }
      : { AWS_PROFILE: source === 'default profile' && id === 'A' ? undefined : id },
  );
}

function captureSignedRequests(api: string) {
  const signed: string[] = [];
  // Let the SDK resolve credentials and sign. Mark each response with its signing identity.
  const handle: NodeHttpHandler['handle'] = async (request) => {
    const auth = request.headers.authorization ?? request.headers.Authorization;
    const id =
      /^AWS4-HMAC-SHA256 Credential=TEST([AB])\//.exec(auth)?.[1] ??
      /^Bearer (token-[AB])$/.exec(auth)?.[1];
    if (!id) {
      throw new Error('Expected a request authenticated with fixture credentials');
    }
    signed.push(id);
    const headers: Record<string, string> = {};
    let body: Readable | Buffer;
    if (api === 'InvokeAgent') {
      headers['x-amz-bedrock-agent-session-id'] = id;
      body = Readable.from([]);
    } else {
      const output =
        api === 'RetrieveAndGenerate'
          ? { text: id }
          : { message: { role: 'assistant', content: [{ text: id }] } };
      body = Buffer.from(JSON.stringify({ output }));
    }
    return { response: { statusCode: 200, headers, body } };
  };
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(handle);
  vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(handle);
  return signed;
}

it.each(['process credentials', 'default profile'])(
  'preserves the selected %s when the environment changes during client construction',
  async (source) => {
    const signed = captureSignedRequests('InvokeModel');
    const provider = providers.InvokeModel();
    const call = () => withCacheEnabled(true, () => provider.callApi(`test prompt ${directory}`));
    selectIdentity(source, 'A');
    const getCredentials = provider.getCredentials.bind(provider);
    // Change sources after the provider captures its settings, before the SDK resolves them.
    const changed = vi.spyOn(provider, 'getCredentials').mockImplementationOnce(() => {
      const credentials = getCredentials();
      selectIdentity(source, 'B');
      return credentials;
    });
    expect((await call()).output).toBe('A');
    expect(changed).toHaveBeenCalled();
    selectIdentity(source, 'A');
    expect(await call()).toMatchObject({ output: 'A', cached: true });
    expect(signed).toEqual(['A']);
  },
);

describe.each(Object.entries(providers))('%s response cache', (api, createProvider) => {
  it.each(['process credentials', 'AWS_PROFILE'])(
    'isolates responses across changes to %s in fresh and reused providers',
    async (source) => {
      const signed = captureSignedRequests(api);

      const call = async (provider = createProvider(), cacheEnabled = true) => {
        const response = await withCacheEnabled(cacheEnabled, () =>
          provider.callApi(`test prompt ${directory}`),
        );
        expect(response.error).toBeUndefined();
        const id = api === 'InvokeAgent' ? response.metadata?.sessionId : response.output;
        return { id, cached: !!response.cached };
      };

      selectIdentity(source, 'A');
      const reused = createProvider();
      expect(await call(reused)).toEqual({ id: 'A', cached: false });
      expect(await call()).toEqual({ id: 'A', cached: true });

      selectIdentity(source, 'B');
      expect(await call(createProvider(), false)).toEqual({ id: 'B', cached: false });
      expect(await call(reused)).toEqual({ id: 'B', cached: false });
      expect(await call()).toEqual({ id: 'B', cached: true });

      selectIdentity(source, 'A');
      expect(await call(reused, false)).toEqual({ id: 'A', cached: false });
      expect(await call(reused)).toEqual({ id: 'A', cached: true });
      expect(signed).toEqual(['A', 'B', 'B', 'A']);
    },
  );
});

it.each(['InvokeAgent', 'RetrieveAndGenerate'] as const)(
  '%s signs with the current invocation credentials when reusing a provider',
  async (api) => {
    selectIdentity('process credentials', 'A');
    const signed = captureSignedRequests(api);
    const provider = providers[api]();
    const call = () => withCacheEnabled(true, () => provider.callApi(directory));
    await call();
    await cliState.withEnvFileOverrides(
      { AWS_ACCESS_KEY_ID: 'TESTB', AWS_SECRET_ACCESS_KEY: 'secretB' },
      call,
    );
    await call();
    expect(signed).toEqual(['A', 'B', 'A']);
  },
);

describe.each(['InvokeModel', 'Converse'] as const)('%s scoped authentication', (api) => {
  it('uses configured and provider-scoped bearer tokens without IAM credentials', async () => {
    await writeFile(path.join(directory, 'credentials'), '');
    const signed = captureSignedRequests(api);
    const provider = providers[api]();
    const call = () => withCacheEnabled(true, () => provider.callApi(directory));
    provider.config.apiKey = 'token-A';
    expect((await call()).output).toBe('token-A');
    delete provider.config.apiKey;
    provider.env = { AWS_BEARER_TOKEN_BEDROCK: 'token-B' };
    expect((await call()).output).toBe('token-B');
    provider.env = { AWS_BEARER_TOKEN_BEDROCK: 'token-A' };
    expect(await call()).toMatchObject({ output: 'token-A', cached: true });
    provider.env = {};
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'token-A' });
    expect((await provider.callApi('fresh prompt')).output).toBe('token-A');
    expect(signed).toEqual(['token-A', 'token-B', 'token-A']);
  });

  it('uses a provider-scoped profile ahead of ambient credentials', async () => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'token-A' });
    const signed = captureSignedRequests(api);
    const provider = providers[api]();
    const call = () => withCacheEnabled(true, () => provider.callApi(directory));
    provider.env = { AWS_PROFILE: 'B' };
    expect((await call()).output).toBe('B');
    provider.env = { AWS_PROFILE: 'A' };
    expect((await call()).output).toBe('A');
    provider.env = { AWS_PROFILE: 'B' };
    expect(await call()).toMatchObject({ output: 'B', cached: true });
    expect(signed).toEqual(['B', 'A']);
  });

  it('selects scoped IAM keys and isolates cache hits despite ambient bearer auth', async () => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'token-B' });
    const signed = captureSignedRequests(api);
    const provider = providers[api]();
    const call = () => withCacheEnabled(true, () => provider.callApi(directory));
    const pair = (id: string) => ({
      AWS_ACCESS_KEY_ID: 'TEST' + id,
      AWS_SECRET_ACCESS_KEY: 'secret' + id,
    });
    provider.env = pair('A');
    expect((await call()).output).toBe('A');
    provider.env = pair('B');
    expect((await call()).output).toBe('B');
    provider.env = pair('A');
    expect(await call()).toMatchObject({ output: 'A', cached: true });
    provider.config.accessKeyId = 'TESTB';
    provider.config.secretAccessKey = 'secretB';
    expect((await call()).output).toBe('B');
    expect(signed).toEqual(['A', 'B', 'B']);
  });
});
