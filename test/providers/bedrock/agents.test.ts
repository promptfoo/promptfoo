import { devNull } from 'node:os';

import {
  InvokeAgentCommand,
  type KnowledgeBaseVectorSearchConfiguration,
  type RetrievalFilter,
} from '@aws-sdk/client-bedrock-agent-runtime';
import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { ProxyAgent } from 'proxy-agent';
import { afterEach, aroundEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../../src/cache';
import { AwsBedrockAgentsProvider } from '../../../src/providers/bedrock/agents';
import { mockProcessEnv } from '../../util/utils';
import { withCompletedCache } from '../openai/shared';
import { eventStream } from './eventStream';

type Options = Partial<AwsBedrockAgentsProvider['config']>;
const question = 'Question';
const guardrailConfiguration = { guardrailId: 'configured', guardrailVersion: '1' };
const agentIds = { agentId: '', agentAliasId: 'alias' };
const provider = (options: Options = {}, route = 'agent') =>
  new AwsBedrockAgentsProvider(route, {
    config: { ...agentIds, region: 'us-west-2', ...options },
  });
const filterConfig = (filter: RetrievalFilter) => ({
  knowledgeBaseId: 'kb',
  retrievalConfiguration: { vectorSearchConfiguration: { filter } },
});
const sessionState = (tenant: string) => ({ promptSessionAttributes: { tenant } });
const withFilter = (tenant: string) => [filterConfig({ equals: { key: 'tenant', value: tenant } })];

async function reply() {
  // Split the UTF-8 bytes of é across two SDK chunk events.
  const { response } = eventStream(
    { chunk: { bytes: Buffer.from([0x63, 0x61, 0x66, 0xc3]).toString('base64') } },
    { trace: { agentId: 'first' } },
    { chunk: { bytes: Buffer.from([0xa9]).toString('base64') } },
    { trace: { agentId: 'second' } },
  );
  return {
    response: {
      ...response,
      headers: { ...response.headers, 'x-amz-bedrock-agent-session-id': 'response-session' },
    },
  };
}

const handleRequest = NodeHttpHandler.prototype.handle;
const send = vi.fn<NodeHttpHandler['handle']>();
aroundEach(withCompletedCache);
beforeEach(() => {
  send.mockReset().mockImplementation(reply);
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
  vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(send);
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'local-key',
      AWS_SECRET_ACCESS_KEY: 'local-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
    },
    { clearPrefixes: ['AWS_'] },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('requires an agent ID from the route or config', () => {
  expect(() => provider({}, '')).toThrow('Agent ID is required');
});

it('allows construction without an alias and reports the missing ID on invocation', async () => {
  const agent = new AwsBedrockAgentsProvider('agent');
  expect(agent.id()).toBe('bedrock-agent:agent');
  expect(await agent.callApi(question)).toEqual({
    error: expect.stringContaining('Agent Alias ID is required'),
  });
  expect(send).not.toHaveBeenCalled();
});

it.each([
  [{ AWS_REGION: 'us-gov-east-1' }, {}, 'us-gov-east-1'],
  [{ AWS_BEDROCK_REGION: 'us-west-2' }, { AWS_DEFAULT_REGION: 'eu-west-1' }, 'eu-west-1'],
  [{ AWS_BEDROCK_REGION: 'us-west-2' }, { AWS_BEDROCK_REGION: '' }, 'us-east-1'],
])('routes the agent with host %j and provider %j to %s', async (ambient, env, region) => {
  mockProcessEnv(ambient);
  const agent = new AwsBedrockAgentsProvider('agent', { config: agentIds, env });
  await agent.callApi(question);
  expect(send.mock.lastCall![0].hostname).toBe(`bedrock-agent-runtime.${region}.amazonaws.com`);
});

it('addresses the configured agent, alias and session and transmits runtime controls', async () => {
  const foundationArn = 'arn:aws:bedrock:us-east-1::foundation-model/';
  const vectorSearchConfiguration: KnowledgeBaseVectorSearchConfiguration = {
    numberOfResults: 10,
    overrideSearchType: 'HYBRID',
    filter: { equals: { key: 'category', value: 'technical' } },
    implicitFilterConfiguration: {
      modelArn: `${foundationArn}local-filter-model`,
      metadataAttributes: [{ key: 'category', type: 'STRING', description: 'Document category' }],
    },
    rerankingConfiguration: {
      type: 'BEDROCK_RERANKING_MODEL',
      bedrockRerankingConfiguration: {
        modelConfiguration: {
          modelArn: `${foundationArn}local-reranker`,
          additionalModelRequestFields: { localFixture: true },
        },
        numberOfRerankedResults: 2,
      },
    },
  };
  const override = { knowledgeBaseId: 'kb', retrievalConfiguration: { vectorSearchConfiguration } };
  const knowledgeBaseConfigurations = [override, { knowledgeBaseId: 'deployed' }];
  const expected = structuredClone(knowledgeBaseConfigurations);
  const agent = provider(
    {
      agentId: 'selected',
      sessionId: 'fixed-session',
      memoryId: 'memory',
      enableTrace: true,
      endSession: true,
      sessionState: { sessionAttributes: { topic: 'garden' } },
      knowledgeBaseConfigurations,
    },
    '',
  );
  expect(agent.id()).toBe('bedrock-agent:selected');
  expect(await agent.callApi(question)).toEqual({
    output: 'café',
    metadata: {
      sessionId: 'response-session',
      memoryId: 'memory',
      trace: [{ agentId: 'first' }, { agentId: 'second' }],
    },
  });
  const request = send.mock.calls[0][0];
  expect(request).toMatchObject({
    hostname: 'bedrock-agent-runtime.us-west-2.amazonaws.com',
    path: '/agents/selected/agentAliases/alias/sessions/fixed-session/text',
    headers: {
      authorization: expect.stringContaining('Credential=local-key/'),
      'amz-sdk-request': expect.stringContaining('max=10'),
    },
  });
  expect(await (await agent.getAgentRuntimeClient()).config.retryStrategy()).toMatchObject({
    mode: 'adaptive',
  });
  expect(JSON.parse(String(request.body))).toEqual({
    inputText: question,
    memoryId: 'memory',
    enableTrace: true,
    endSession: true,
    sessionState: {
      sessionAttributes: { topic: 'garden' },
      knowledgeBaseConfigurations: [expected[0]],
    },
  });
  expect(knowledgeBaseConfigurations).toEqual(expected);
});

it('discards partial text when the agent fails and lets the caller retry', async () => {
  send.mockResolvedValueOnce(
    eventStream(
      { chunk: { bytes: Buffer.from('partial').toString('base64') } },
      { dependencyFailedException: { message: 'service failed' } },
    ),
  );
  const agent = provider();
  expect(await agent.callApi(question)).toEqual({
    error: 'Failed to invoke agent: service failed',
  });
  expect((await agent.callApi(question)).output).toBe('café');
});

it('starts distinct sessions for invocations without a session ID', async () => {
  const agent = provider();
  await agent.callApi(question);
  await withCacheEnabled(false, () => agent.callApi(question));
  const paths = send.mock.calls.map(([request]) => request.path);
  for (const path of paths) {
    expect(path).toMatch(/^\/agents\/agent\/agentAliases\/alias\/sessions\/[^/]+\/text$/);
  }
  expect(new Set(paths).size).toBe(2);
});

it('installs a proxy agent and five-minute request timeout for HTTPS_PROXY', async () => {
  mockProcessEnv({ HTTPS_PROXY: 'http://proxy.example' });
  const client = await provider().getAgentRuntimeClient();
  // Abort at the transport so the SDK reaches the handler's lazy configuration
  // without opening a socket. A pre-aborted command can skip the handler entirely.
  const handler = client.config.requestHandler as NodeHttpHandler;
  send.mockImplementationOnce((request) =>
    handleRequest.call(handler, request, { abortSignal: AbortSignal.abort() }),
  );
  const command = new InvokeAgentCommand({
    agentId: 'agent',
    agentAliasId: 'alias',
    sessionId: 'session',
  });
  await expect(client.send(command)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(handler.httpHandlerConfigs()).toMatchObject({
    httpsAgent: expect.any(ProxyAgent),
    requestTimeout: 300_000,
  });
  client.destroy();
});

it.each([undefined, { sessionAttributes: { topic: 'garden' } }])(
  'omits ID-only overrides with session state %j',
  async (state) => {
    const agent = provider({
      sessionState: state,
      knowledgeBaseConfigurations: [{ knowledgeBaseId: 'kb' }],
    });
    await agent.callApi(question);
    expect(JSON.parse(String(send.mock.calls[0][0].body)).sessionState).toEqual(state);
  },
);

async function sentFilter(filter: RetrievalFilter) {
  const agent = provider({ knowledgeBaseConfigurations: [filterConfig(filter)] });
  expect((await agent.callApi(question)).output).toBe('café');
  const { sessionState } = JSON.parse(String(send.mock.calls[0][0].body));
  return sessionState.knowledgeBaseConfigurations[0].retrievalConfiguration
    .vectorSearchConfiguration.filter;
}

it.each([
  {
    andAll: [
      { equals: { key: 'documentType', value: 'manual' } },
      {
        orAll: [
          { in: { key: 'category', value: ['technical', 'reference'] } },
          { notIn: { key: 'product', value: ['obsolete'] } },
        ],
      },
    ],
  },
  { notEquals: { key: 'archived', value: false } },
  { greaterThan: { key: 'revision', value: 0 } },
  { greaterThanOrEquals: { key: 'revision', value: 0 } },
  { lessThan: { key: 'revision', value: 10 } },
  { lessThanOrEquals: { key: 'revision', value: 10 } },
  { startsWith: { key: 'product', value: 'widget' } },
  { listContains: { key: 'products', value: 'widget-pro' } },
  { stringContains: { key: 'product', value: 'widget' } },
] satisfies RetrievalFilter[])('sends the selected filter %j', async (filter) => {
  const expected = structuredClone(filter);
  expect(await sentFilter(filter)).toEqual(expected);
});

it('counts only defined operators when validating a filter', async () => {
  const equals = { key: 'category', value: 'technical' };
  expect(await sentFilter({ equals, notEquals: undefined })).toEqual({ equals });
});

it('accepts the SDK escape hatch for new filter operators', async () => {
  expect(
    await sentFilter({ $unknown: ['futureOperator', { key: 'category', value: 'technical' }] }),
  ).toEqual({
    futureOperator: { key: 'category', value: 'technical' },
  });
});

it.each([
  { category: 'technical' },
  null,
  {},
  { equals: 'technical' },
  { equals: { key: 'category' } },
  { equals: { value: 'technical' } },
  { equals: { key: 'category', value: 'technical' }, product: 'extra' },
  { equals: { key: 'category', value: 'technical' }, notEquals: { key: 'other', value: 'old' } },
  { andAll: [{ equals: { key: 'category', value: 'technical' } }] },
  { orAll: [{ equals: { key: 'category', value: 'technical' } }, { product: 'widget' }] },
])('rejects invalid filter %j before client creation and cache access', async (filter) => {
  const agent = provider({
    knowledgeBaseConfigurations: [
      { knowledgeBaseId: 'legacy' },
      filterConfig(filter as RetrievalFilter),
    ],
  });
  const acquire = vi.spyOn(agent, 'getAgentRuntimeClient');
  const lookup = vi.spyOn(getCache(), 'get');
  const result = await agent.callApi(question);
  expect(result.error).toContain(
    'knowledgeBaseConfigurations[1].retrievalConfiguration.vectorSearchConfiguration.filter',
  );
  expect(result.error).toContain('one operator');
  expect(acquire).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});

it('ignores pre-v3 guardrail claims and reports only service metadata when tracing is off', async () => {
  // Entries written by the original and v2 caches for this request.
  for (const legacyKey of [
    'bedrock-agent:agent:alias:us-west-2:edbdbfbcefca330f2110a644cb2da5aac71b49d0f4774e8092c02307b160fcfd',
    'bedrock-agent:v2:agent:alias:us-west-2:edbdbfbcefca330f2110a644cb2da5aac71b49d0f4774e8092c02307b160fcfd',
  ]) {
    await getCache().set(
      legacyKey,
      '{"output":"legacy","metadata":{"guardrails":{"applied":true,"guardrailId":"configured","guardrailVersion":"1"}}}',
    );
  }
  expect(await provider({ guardrailConfiguration }).callApi(question)).toEqual({
    output: 'café',
    metadata: { sessionId: 'response-session' },
  });
});

it('replays private responses only for matching queries, tenants and filters', async () => {
  const save = vi.spyOn(getCache(), 'set');
  const base = {
    sessionState: sessionState('PRIVATE tenant'),
    knowledgeBaseConfigurations: withFilter('PRIVATE filter'),
  };
  const prompt = 'PRIVATE prompt';
  const result = { output: 'café', metadata: { sessionId: 'response-session' } };
  expect(await provider(base).callApi(prompt)).toEqual(result);
  expect(await provider(base).callApi(prompt)).toEqual({ ...result, cached: true });
  expect(send).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0]).not.toContain('PRIVATE');
  expect(await provider(base).callApi(question)).toEqual(result);
  for (const change of [
    { sessionState: sessionState('other') },
    { knowledgeBaseConfigurations: withFilter('other') },
    { agentId: 'other' },
    { agentAliasId: 'other' },
    { region: 'us-east-1' },
  ]) {
    expect(await provider({ ...base, ...change }).callApi(prompt), JSON.stringify(change)).toEqual(
      result,
    );
  }
});

it('keeps explicitly credentialed agents out of the shared cache', async () => {
  const load = vi.spyOn(getCache(), 'get');
  const save = vi.spyOn(getCache(), 'set');
  for (const owner of ['first', 'second']) {
    const p = provider({ accessKeyId: owner, secretAccessKey: owner + '-secret' });
    expect((await p.callApi(question)).output).toBe('café');
    expect(send.mock.lastCall![0].headers.authorization).toContain('Credential=' + owner + '/');
  }
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('keeps credentials selected during asynchronous client construction out of cache', async () => {
  const load = vi.spyOn(getCache(), 'get');
  const save = vi.spyOn(getCache(), 'set');
  const agent = provider();
  const initializing = agent.getAgentRuntimeClient();
  agent.config.accessKeyId = 'explicit';
  agent.config.secretAccessKey = 'secret';
  await initializing;
  delete agent.config.accessKeyId;
  delete agent.config.secretAccessKey;
  expect((await agent.callApi(question)).output).toBe('café');
  expect(send.mock.lastCall![0].headers.authorization).toContain('Credential=local-key/');
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
