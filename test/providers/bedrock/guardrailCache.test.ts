import { BedrockRuntime } from '@aws-sdk/client-bedrock-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AwsBedrockConverseProvider } from '../../../src/providers/bedrock/converse';
import { AwsBedrockCompletionProvider } from '../../../src/providers/bedrock/index';

import type { BedrockOptions } from '../../../src/providers/bedrock/base';

const cache = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cache')>()),
  getCache: async () => cache,
  isCacheEnabled: () => true,
}));

const credentials = { accessKeyId: 'fixture', secretAccessKey: 'fixture' };
const guard = { guardrailIdentifier: 'a', guardrailVersion: '1' };
const clients: BedrockRuntime[] = [];
afterEach(() => {
  clients.forEach((client) => client.destroy());
  clients.length = 0;
  cache.clear();
});

// Echo the guardrail fields that survived SDK serialization to identify each response.
async function handle(request: { headers: Record<string, string>; body?: unknown }) {
  const settings = JSON.parse(String(request.body)).guardrailConfig ?? {
    guardrailIdentifier: request.headers['x-amzn-bedrock-guardrailidentifier'],
    guardrailVersion: request.headers['x-amzn-bedrock-guardrailversion'],
    trace: request.headers['x-amzn-bedrock-trace'],
  };
  const id = settings.guardrailIdentifier;
  const blocked = id === 'a';
  const response = {
    output: { message: { role: 'assistant', content: [{ text: JSON.stringify(settings) }] } },
    stopReason: blocked ? 'guardrail_intervened' : 'end_turn',
    'amazon-bedrock-guardrailAction': id && (blocked ? 'INTERVENED' : 'NONE'),
  };
  return {
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(response)),
    },
  };
}

describe.each([
  ['InvokeModel', AwsBedrockCompletionProvider, 'ENABLED'],
  ['Converse', AwsBedrockConverseProvider, 'enabled'],
] as const)('%s guardrail cache', (api, Provider, trace) => {
  function fixture(config: BedrockOptions = {}) {
    const provider = new Provider('us.amazon.nova-pro-v1:0', {
      config: { ...credentials, ...config },
    });
    const client = new BedrockRuntime({
      region: 'us-east-1',
      credentials,
      requestHandler: { handle },
    });
    clients.push(client);
    provider.bedrock = client;
    return (overrides = {}, bustCache?: boolean) =>
      provider.callApi('hello', {
        vars: {},
        prompt: { label: 'hello', raw: 'hello', config: overrides },
        bustCache,
      });
  }

  it('shares only matching wire settings across prompt and provider configurations', async () => {
    const prompt = fixture();
    const cases: BedrockOptions[] = [
      {},
      guard,
      { ...guard, guardrailIdentifier: 'b' },
      { ...guard, guardrailVersion: '2' },
      { ...guard, trace },
    ];
    for (const expected of cases) {
      const live = await prompt(expected);
      expect(live.cached).not.toBe(true);
      expect(JSON.parse(String(live.output))).toEqual(expected);
      const id = expected.guardrailIdentifier;
      const flagged = id === 'a' ? true : id && api === 'InvokeModel' ? false : undefined;
      expect(live.guardrails?.flagged).toBe(flagged);

      const provider = fixture(expected);
      const replay = await provider({ guardrailIdentifier: '', guardrailVersion: null });
      expect(replay).toMatchObject({ cached: true, output: live.output });
      expect(replay.guardrails).toEqual(live.guardrails);
    }
  });

  it('inherits the provider ID and normalizes version and trace overrides', async () => {
    const call = fixture(guard);
    const result = await call({ guardrailVersion: 2, trace: 'enabled' });
    expect(JSON.parse(String(result.output))).toEqual({ ...guard, guardrailVersion: '2', trace });
    expect((await call({ guardrailVersion: '2', trace: 'ENABLED' })).cached).toBe(true);
  });

  it('bypasses both cache reads and writes for a fresh evaluation', async () => {
    const call = fixture(guard);
    await call({}, true);
    expect(cache.size).toBe(0);
    await call();
    expect((await call()).cached).toBe(true);
    expect((await call({}, true)).cached).not.toBe(true);
  });
});
