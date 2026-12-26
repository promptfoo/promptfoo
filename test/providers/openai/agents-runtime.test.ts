import {
  Agent,
  OpenAIProvider,
  setDefaultModelProvider,
  setTracingDisabled,
  Usage,
} from '@openai/agents';
import OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiAgentsProvider } from '../../../src/providers/openai/agents';
import { detailedUsage } from '../../factories/literalFixtures';
import * as msg from '../../factories/messages';
import { loadWithConfig } from '../loadWithConfig';
import type { Model, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents';

const scriptedModel = (response: (request: ModelRequest) => Promise<ModelResponse>) =>
  ({
    getResponse: vi.fn(response),
    async *getStreamedResponse(): AsyncIterable<StreamEvent> {
      throw new Error('This fixture uses non-streamed model responses');
    },
  }) satisfies Model;

function reply(text: string): ModelResponse {
  const role = 'assistant';
  return {
    usage: new Usage({
      requests: 1,
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
      inputTokensDetails: [{ cached_tokens: 2, nested: { ignored_tokens: 99 } }],
      outputTokensDetails: [{ reasoning_tokens: 1 }],
    }),
    output: [{ type: 'message', role, status: 'completed', content: [msg.outputText(text)] }],
  };
}

describe('OpenAiAgentsProvider with the installed SDK', () => {
  beforeEach(() => {
    setTracingDisabled(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setTracingDisabled(false);
  });

  const cases = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'];
  it.each(cases)('sends the %s override through the SDK Responses transport', async (model) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        id: 'resp_1',
        object: 'response',
        model,
        status: 'completed',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Ready.', annotations: [] }],
          },
        ],
      }),
    );
    const client = new OpenAI({ apiKey: 'fixture', fetch });
    setDefaultModelProvider(new OpenAIProvider({ openAIClient: client }));
    try {
      const provider = new OpenAiAgentsProvider('fixture', {
        config: { agent: new Agent({ name: 'Fixture', model: 'gpt-5.6-luna' }), model },
      });
      expect((await provider.callApi('Say ready.')).output).toBe('Ready.');
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0];
      expect(String(url)).toMatch(/\/v1\/responses$/);
      const body = JSON.parse(init!.body as string);
      expect(body.model).toBe(model);
      const actual = [undefined, 'low', 'medium', 'high', 'xhigh', 'max'];
      expect(actual).toContain(body.reasoning?.effort);
      expect(body.temperature).toBeUndefined();
    } finally {
      setDefaultModelProvider(new OpenAIProvider({ cacheResponsesWebSocketModels: false }));
    }
  });

  it('preserves conversation history and numeric usage through the real runner and session', async () => {
    const model = scriptedModel(async () => reply('Remembered.'));
    const provider = await loadWithConfig('openai:agents:session-fixture', {
      agent: new Agent({ name: 'Session fixture', model }),
      session: { type: 'memory', sessionId: 'sdk-session' },
    });

    const first = await provider.callApi('Remember the word cedar.');
    const second = await provider.callApi('What did I ask you to remember?');

    const counts = { total: 10, prompt: 7, completion: 3, cached: 2, numRequests: 1 };
    const output = 'Remembered.';
    const details = { reasoning: 1, cacheReadInputTokens: 2 };
    expect(first).toMatchObject({ output, tokenUsage: detailedUsage(counts, details) });
    expect(second.output).toBe('Remembered.');
    expect(model.getResponse).toHaveBeenCalledTimes(2);
    const resumedInput = JSON.stringify(model.getResponse.mock.calls[1][0].input);
    expect(resumedInput).toContain('Remember the word cedar.');
    expect(resumedInput).toContain('Remembered.');
    expect(resumedInput).toContain('What did I ask you to remember?');
  });

  it('surfaces model failures instead of returning an output to score', async () => {
    const model = scriptedModel(async () => {
      throw new Error('Scripted model failure');
    });
    const options = { config: { agent: new Agent({ name: 'Failure fixture', model }) } };
    const provider = new OpenAiAgentsProvider('failure-fixture', options);

    await expect(provider.callApi('Fail this request.')).rejects.toThrow('Scripted model failure');
    expect(model.getResponse).toHaveBeenCalledTimes(1);
  });

  it('propagates cancellation to an active real SDK model call', async () => {
    const started = Promise.withResolvers<void>();
    const model = scriptedModel(async ({ signal }) => {
      expect(signal).toBeDefined();
      started.resolve();
      return new Promise((_resolve, reject) => {
        signal!.addEventListener(
          'abort',
          () => reject(new DOMException('Model call aborted', 'AbortError')),
          { once: true },
        );
      });
    });
    const options = { config: { agent: new Agent({ name: 'Abort fixture', model }) } };
    const provider = new OpenAiAgentsProvider('abort-fixture', options);
    const controller = new AbortController();
    const outcome = expect(
      provider.callApi('Wait until cancelled.', undefined, { abortSignal: controller.signal }),
    ).rejects.toThrow(/abort/i);
    await started.promise;
    controller.abort();
    await outcome;
    expect(model.getResponse).toHaveBeenCalledTimes(1);
  });
});
