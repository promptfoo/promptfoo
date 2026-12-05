import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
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
    const id = /^AWS4-HMAC-SHA256 Credential=TEST([AB])\//.exec(request.headers.authorization)?.[1];
    if (!id) {
      throw new Error('Expected a SigV4 request signed with a fixture access key');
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
