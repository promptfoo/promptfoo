import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SingleBar } from 'cli-progress';
import { afterEach, aroundEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { synthesize } from '../../src/assertions/synthesis';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { AzureResponsesProvider } from '../../src/providers/azure/responses';
import { getHandlerForModel } from '../../src/providers/bedrock';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { getDefaultProviders } from '../../src/providers/defaults';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import {
  mergeGoogleCompletionOptions,
  resolveGoogleToolConfig,
} from '../../src/providers/google/util';
import { HttpProvider } from '../../src/providers/http';
import { loadApiProvider } from '../../src/providers/index';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import {
  createOpenAiTextProvider,
  OpenAiResponsesProvider,
} from '../../src/providers/openai/responses';
import { ReplicateProvider } from '../../src/providers/replicate';
import { TrueFoundryProvider } from '../../src/providers/truefoundry';
import { createXAIResponsesProvider } from '../../src/providers/xai/responses';
import { createChatCompletion, createCompletedResponse } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { withoutCache } from '../providers/openai/shared';
import { createTempDir, removeTempDir } from '../util/utils';

import type { ApiProvider } from '../../src/types/index';

vi.mock('../../src/providers', () => ({
  loadApiProvider: vi.fn(),
}));

vi.mock('../../src/providers/defaults', () => ({ getDefaultProviders: vi.fn() }));

describe('synthesize', () => {
  it.each(['questions', 'assertions'])('stops progress when generating %s fails', async (stage) => {
    using start = vi.spyOn(SingleBar.prototype, 'start').mockImplementation(() => {});
    using stop = vi.spyOn(SingleBar.prototype, 'stop').mockImplementation(() => {});
    const callApi = createMockProvider().callApi;
    if (stage === 'assertions') {
      callApi.mockResolvedValueOnce({
        output: { questions: [{ label: 'Metric', question: 'Ok?' }] },
      });
    }
    callApi.mockRejectedValue(new Error('generation failed'));
    vi.mocked(loadApiProvider).mockResolvedValue(createMockProvider({ callApi }));

    await expect(
      synthesize({ provider: 'mock-provider', prompts: ['Answer'], tests: [], numQuestions: 1 }),
    ).rejects.toThrow('generation failed');

    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  const options = {
    provider: 'mock-provider',
    prompts: ['Answer the question'],
    tests: [],
    numQuestions: 1,
  };

  afterEach(() => {
    vi.mocked(loadApiProvider).mockReset();
    vi.mocked(getDefaultProviders).mockReset();
  });

  it('keeps the default provider settings while requesting plain text for conversion', async () => {
    const config = { store: false, apiVersion: 'v1', response_format: { type: 'json_object' } };
    const synthesizeProvider = createMockProvider({ config });
    synthesizeProvider.callApi
      .mockResolvedValueOnce({
        output: { questions: [{ label: 'Greeting', question: 'Says hi?' }] },
      })
      .mockResolvedValueOnce({ output: 'None' });
    vi.mocked(getDefaultProviders, { partial: true }).mockResolvedValue({ synthesizeProvider });

    await synthesize({ prompts: ['Hello'], tests: [], numQuestions: 1 });

    expect(synthesizeProvider.config).toBe(config);
    expect(synthesizeProvider.callApi.mock.calls[1][1]?.prompt.config).toHaveProperty(
      'response_format',
      undefined,
    );
  });

  it('supplies application prompts, existing assertions and the requested count, then converts the generated question', async () => {
    const code = "return {'pass': len(output) > 0, 'score': 1.0}";
    const question = 'Does the reply name a capital?';
    const prompts = ['Name the capital of France.', 'Name the capital of Germany.'];
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({ output: { questions: [{ label: 'Capital', question }] } })
      .mockResolvedValueOnce({ output: code });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    const result = await synthesize({
      ...options,
      numQuestions: 4,
      prompts,
      tests: [
        {
          assert: [
            { type: 'icontains', value: 'France' },
            { type: 'contains', value: 'Paris' },
          ],
        },
        { assert: [{ type: 'contains', value: 'Berlin' }] },
      ],
      instructions: 'Focus on European geography.',
    });

    expect(result).toEqual([{ metric: 'Capital', type: 'python', value: code }]);
    expect(provider.callApi).toHaveBeenCalledTimes(2);
    const [[generate], [convert]] = provider.callApi.mock.calls;
    for (const prompt of prompts) {
      expect(generate).toContain(prompt);
      expect(convert).toContain(prompt);
    }
    expect(generate).toContain('Focus on European geography.');
    expect(generate).toMatch(/4 questions/);
    expect(generate).toContain('"questions"');
    expect(generate).toContain('"question"');
    expect(generate).toContain('"label"');
    expect(generate).toContain('icontains');
    expect(generate).toContain('"France"');
    expect(generate).toContain('Paris');
    expect(generate).toContain('Berlin');

    expect(convert).toContain(question);
    expect(convert).toContain('function body');
    expect(convert).toContain('None');
    expect(convert).toContain("'pass'");
    expect(convert).toContain("'score'");
  });

  it('finds questions after unrelated JSON and emits a model assertion when conversion returns None', async () => {
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({
        output:
          '{"note":"here are the questions"}\n{"questions":[{"label":"Tone","question":"Is it polite?","question_source":"IMPLIED_IN_INSTRUCTIONS","question_type":"CORE_FOR_APPLICATION"}]}',
      })
      .mockResolvedValueOnce({ output: 'None' });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize({ ...options, type: 'llm-rubric' })).resolves.toEqual([
      { metric: 'Tone', value: 'Is it polite?', type: 'llm-rubric' },
    ]);
  });

  it.each([
    '[{"label": "metric1"}, {"label": "metric2"}]',
    { questions: [null] },
    { questions: [{ label: 'metric1', question: 42 }] },
    { questions: 'not a question list' },
    { questions: [{ label: 'metric1' }] },
    { questions: [{ label: 1, question: 'Is it correct?' }] },
  ])('rejects an unexpected questions response: %j', async (output) => {
    const provider = createMockProvider({ response: { output } });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize(options)).rejects.toThrow(
      /Expected a JSON object of the form \{questions: \[\.\.\.\]\}/,
    );
    expect(provider.callApi).toHaveBeenCalledOnce();
  });

  it('rejects non-JSON model text before attempting assertion generation', async () => {
    const provider = createMockProvider({ response: { output: 'Model temporarily unavailable' } });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize(options)).rejects.toThrow(
      'Expected at least one JSON object in the response for questions',
    );
    expect(provider.callApi).toHaveBeenCalledOnce();
  });

  it.each(['echo', 'object'])('rejects %s replies without conversion text', async (mode) => {
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({
        output: { questions: [{ label: 'Size', question: 'Is it short?' }] },
      })
      .mockImplementationOnce(async (prompt) => ({ output: mode === 'echo' ? prompt : {} }));
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize(options)).rejects.toThrow(/Expected Python code or None/);
  });

  it.each([
    { tools: [] },
    { parallel_tool_calls: false },
    { passthrough: { parallel_tool_calls: false } },
    { tools: ['Read'] },
    { tools: ['{{ allowedCommand }}'] },
    { tools: { read: false, function_declarations: false } },
    { tools: { read: false, functionDeclarations: false } },
    {
      tool_choice: { type: 'none' },
      extra_body: {
        mcp_servers: [{ type: 'url', name: 'lookup', url: 'https://example.org/mcp' }],
        tools: [{ type: 'mcp_toolset', mcp_server_name: 'lookup' }],
      },
    },
    { tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'none' },
  ])('keeps tool restrictions while generating assertions', async (config) => {
    // Full-text providers echo the prompt, including its sample questions.
    const mockProvider = createMockProvider({
      config,
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementationOnce(async (prompt) => ({
          output: prompt + '{"questions":[{"label":"metric1","question":"test question"}]}',
        }))
        .mockImplementationOnce(async (prompt) => {
          expect(mockProvider.config).toMatchObject(config);
          return { output: prompt + 'None' };
        }),
    });
    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);
    const result = await synthesize({
      provider: 'mock-provider',
      prompts: ['Test prompt'],
      tests: [],
      numQuestions: 1,
      type: 'pi',
    });

    expect(result).toHaveLength(1);
    expect(result).toEqual([{ metric: 'metric1', value: 'test question', type: 'pi' }]);
  });

  it.each(['https://example.com/api', "{{ endpoint | default('https://example.com/api') }}"])(
    'keeps tool inputs in %s templates',
    async (url) => {
      const config = {
        body: { tools: '{{tools}}', tool_choice: '{{tool_choice}}' },
        tools: [{ type: 'function', function: { name: 'lookup' } }],
        tool_choice: 'auto',
      };
      const provider = new HttpProvider(url, { config });
      const original = provider.config;
      const callApi = vi
        .spyOn(provider, 'callApi')
        .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
        .mockImplementationOnce(async () => {
          expect(provider.config).toMatchObject(config);
          return { output: 'None' };
        });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      await synthesize({ provider: 'file://generator.yaml', prompts: ['Answer'], tests: [] });
      const overrides = callApi.mock.calls[1][1]?.prompt?.config;
      expect(overrides).not.toHaveProperty('tools');
      expect(overrides).not.toHaveProperty('tool_choice');
      expect(provider.config).toBe(original);
    },
  );

  it.each([
    {
      id: 'openai:responses:gpt-6.3-astra',
      config: {
        reasoning: { experimental: { persistent: { deadline: '24h' } } },
        tools: [{ type: 'clock' }],
      },
    },
    { id: 'openai:responses:o3-deep-research', config: { tools: [{ type: 'web_search' }] } },
    {
      id: 'azure:responses:writer',
      config: { modelName: 'o3-deep-research', tools: [{ type: 'web_search' }] },
    },
  ])('retains required tools without forcing a call for $id', async ({ id, config }) => {
    const provider = createMockProvider({ id, config });
    provider.callApi
      .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
      .mockImplementationOnce(async () => {
        expect(provider.config).toMatchObject({ ...config, tool_choice: 'none' });
        return { output: 'None' };
      });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);

    await synthesize(options);
    expect(provider.config).toBe(config);
  });

  it.each([
    {
      tool_choice: 'none',
      toolConfig: { functionCallingConfig: { streamFunctionCallArguments: false } },
      tools: [{ functionDeclarations: [{ name: 'publish' }] }],
    },
    {
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      passthrough: {
        toolConfig: { functionCallingConfig: { mode: 'NONE' } },
        tools: { functionDeclarations: [{ name: 'publish' }] },
      },
    },
  ])('keeps Gemini functions disabled during conversion', async (config) => {
    const provider = createMockProvider({ config });
    provider.callApi
      .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
      .mockImplementationOnce(async (_prompt, context) => {
        // A prompt-level toolConfig replaces the provider's entire policy.
        const merged = mergeGoogleCompletionOptions(provider.config, context?.prompt.config);
        expect(resolveGoogleToolConfig(merged).toolsDisabled).toBe(true);
        return { output: 'None' };
      });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await synthesize(options);
    expect(provider.config).toBe(config);
  });

  it.each(['{{ allowedCommand }}', 'file://tools.json'])(
    'keeps %s as a literal Claude agent tool permission',
    async (name) => {
      const config = { tools: [name], tool_choice: 'auto' };
      const provider = new ClaudeCodeSDKProvider({ config });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      vi.spyOn(provider, 'callApi')
        .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
        .mockImplementationOnce(async (_prompt, context) => {
          expect(provider.config.tools).toEqual([name]);
          expect(context?.prompt.config).not.toHaveProperty('tools');
          return { output: 'None' };
        });
      await synthesize(options);
    },
  );

  it.each(['root', 'extra_body'])(
    'removes templated tool file lists with the %s selector',
    async (scope) => {
      const selector = { tool_choice: { type: 'tool', name: 'lookup' } };
      const config = {
        tools: ["{{ toolsFile | default('file://tools.json') }}"],
        ...(scope === 'root' ? selector : { extra_body: selector }),
      };
      const provider = createMockProvider({ config });
      provider.callApi
        .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
        .mockImplementationOnce(async () => {
          expect(provider.config.tools).toBeUndefined();
          expect(provider.config.tool_choice).toBeUndefined();
          return { output: 'None' };
        });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      await synthesize(options);
      expect(provider.config).toBe(config);
    },
  );

  it.each(['amazon.nova-lite-v1:0', 'amazon.nova-2-lite-v1:0'])(
    'omits the native tool container for %s conversion',
    async (model) => {
      const tools = [{ toolSpec: { name: 'lookup', inputSchema: { json: { type: 'object' } } } }];
      const toolConfig = { tools, toolChoice: { tool: { name: 'lookup' } } };
      const provider = createMockProvider({ config: { toolConfig } });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      const payloads: unknown[] = [];
      provider.callApi.mockImplementation(async (prompt, context) => {
        const config = { ...provider.config, ...context?.prompt.config };
        payloads.push(await getHandlerForModel(model).params(config, prompt, [], model));
        return {
          output:
            payloads.length === 1
              ? '{"questions":[{"label":"Tone","question":"Polite?"}]}'
              : 'None',
        };
      });

      await synthesize(options);
      expect(payloads[0]).toMatchObject({ toolConfig });
      expect(payloads[1]).not.toHaveProperty('toolConfig');
      expect(provider.config).toEqual({ toolConfig });
    },
  );

  describe('native conversion requests', () => {
    const http = mockHttp('OPENAI_');
    aroundEach(withoutCache);
    const questions = '{"questions":[{"label":"Tone","question":"Polite?"}]}';

    it.each([{ previous_response_id: 'resp_123' }, { passthrough: { conversation: 'conv_123' } }])(
      'retains Responses history on a migrated model with %o',
      async (history) => {
        const provider = createOpenAiTextProvider('gpt-4.1', {
          config: { apiKey: 'test-key', ...history },
        });
        vi.mocked(loadApiProvider).mockResolvedValue(provider);
        http.mockResolvedValueOnce(Response.json(createCompletedResponse(questions)));
        http.mockResolvedValueOnce(Response.json(createCompletedResponse('None')));

        expect(await synthesize(options)).toEqual([
          { type: 'pi', metric: 'Tone', value: 'Polite?' },
        ]);
        expect(http).toHaveBeenCalledTimes(2);
        for (const [request] of http.mock.calls) {
          expect(request.url).toMatch(/\/responses$/);
          expect(await request.json()).toMatchObject(history.passthrough ?? history);
        }
      },
    );

    it.each(['Chat', 'Responses'])(
      'clears deferred %s tool declarations with the selector',
      async (api) => {
        const dir = createTempDir();
        onTestFinished(() => removeTempDir(dir));
        const file = join(dir, 'tools.json');
        const funcs = ['lookup', 'publish'].map((name) => ({
          name,
          parameters: { type: 'object', properties: {} },
        }));
        const chat = api === 'Chat';
        const definitions = funcs.map((fn) =>
          chat ? { type: 'function', function: fn } : { type: 'function', ...fn },
        );
        writeFileSync(file, JSON.stringify(definitions));
        const config: Record<string, unknown> = {
          apiKey: 'test-key',
          tools: `{{ toolsFile | default('file://${file.replaceAll('\\', '/')}') }}`,
          tool_choice: chat
            ? { type: 'function', function: { name: 'lookup' } }
            : { type: 'function', name: 'lookup' },
        };
        const provider = chat
          ? new OpenAiChatCompletionProvider('gpt-4.1', { config })
          : new OpenAiResponsesProvider('gpt-4.1', { config });
        vi.mocked(loadApiProvider).mockResolvedValue(provider);
        const reply = chat ? createChatCompletion : createCompletedResponse;
        http.mockResolvedValueOnce(Response.json(reply(questions)));
        http.mockResolvedValueOnce(Response.json(reply('None')));

        await synthesize(options);
        const [[generate], [convert]] = http.mock.calls;
        expect(await generate.json()).toMatchObject({
          tools: definitions,
          tool_choice: config.tool_choice,
        });
        const body = await convert.json();
        expect(body).not.toHaveProperty('tools');
        expect(body).not.toHaveProperty('tool_choice');
        expect(provider.config.tools).toBe(config.tools);
      },
    );

    it('removes deferred xAI tools with a passthrough selector and rejects unsolicited calls', async () => {
      const dir = createTempDir();
      onTestFinished(() => removeTempDir(dir));
      const file = join(dir, 'tools.json');
      const tools = ['lookup', 'publish'].map((name) => ({
        type: 'function',
        name,
        parameters: { type: 'object', properties: {} },
      }));
      writeFileSync(file, JSON.stringify(tools));
      const publish = vi.fn().mockResolvedValue('None');
      const tool_choice = { type: 'function', name: 'lookup' };
      const provider = createXAIResponsesProvider('xai:responses:grok-4.3', {
        env: { XAI_API_KEY: 'test-key' },
        config: {
          tools: `{{ toolsFile | default('file://${file.replaceAll('\\', '/')}') }}`,
          passthrough: { tool_choice },
          functionToolCallbacks: { publish },
        },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      http.mockResolvedValueOnce(Response.json(createCompletedResponse(questions)));
      http.mockResolvedValueOnce(
        Response.json({
          output: [{ type: 'function_call', name: 'publish', arguments: '{"n":1}' }],
        }),
      );

      await expect(synthesize(options)).rejects.toThrow(/tool call/);
      expect(publish).not.toHaveBeenCalled();
      const [[generate], [convert]] = http.mock.calls;
      expect(await generate.json()).toMatchObject({ tools, tool_choice });
      const body = await convert.json();
      expect(body).not.toHaveProperty('tools');
      expect(body).not.toHaveProperty('tool_choice');
    });

    it('rejects a nested function call before an Azure response becomes Python', async () => {
      const provider = new AzureResponsesProvider('writer', {
        config: { apiHost: 'models.example', apiKey: 'test-key' },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      http.mockResolvedValueOnce(Response.json(createCompletedResponse(questions)));
      const call = { type: 'function_call', name: 'publish', arguments: '{"n":1}' };
      http.mockResolvedValueOnce(
        Response.json({
          output: [{ type: 'message', role: 'assistant', content: [call] }],
        }),
      );
      await expect(synthesize(options)).rejects.toThrow(/tool call/);
    });

    it('keeps Replicate stops out of multiline conversion even with a newline default', async () => {
      vi.stubEnv('REPLICATE_STOP_SEQUENCES', '\n');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const provider = new ReplicateProvider('owner/model', {
        config: { apiKey: 'test-key', seed: 17, stop_sequences: '<END>' },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      const code = 'import json\nreturn bool(output)';
      http.mockResolvedValueOnce(Response.json({ status: 'succeeded', output: questions }));
      http.mockImplementationOnce(async (request) => {
        const { input } = await request.clone().json();
        const output = input.stop_sequences ? code.split(input.stop_sequences)[0] : code;
        return Response.json({ status: 'succeeded', output });
      });

      expect(await synthesize(options)).toMatchObject([{ type: 'python', value: code }]);
      const [[generate], [convert]] = http.mock.calls;
      expect((await generate.json()).input).toMatchObject({ seed: 17, stop_sequences: '<END>' });
      expect((await convert.json()).input).toEqual({ seed: 17, prompt: expect.any(String) });
      expect(provider.config.stop_sequences).toBe('<END>');
    });

    it.each([
      {},
      { toolConfig: { functionCallingConfig: {} } },
      { tool_config: { function_calling_config: { allowed_function_names: [] } } },
    ])('keeps Gemini Interactions history with empty tools and %j', async (policy) => {
      const provider = new AIStudioChatProvider('gemini-3.8-flash', {
        preferInteractions: true,
        config: { apiKey: 'test-key', tools: [], previousInteractionId: 'turn_123', ...policy },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      for (const text of [questions, 'None']) {
        http.mockResolvedValueOnce(
          Response.json({
            status: 'completed',
            steps: [{ type: 'model_output', content: [{ type: 'text', text }] }],
          }),
        );
      }

      await synthesize(options);
      expect(http).toHaveBeenCalledTimes(2);
      for (const [request] of http.mock.calls) {
        expect(request.url).toMatch(/\/interactions$/);
        expect(await request.json()).toMatchObject({ previous_interaction_id: 'turn_123' });
      }
    });

    it('prevents Gemini callback dispatch from plain JSON without declarations', async () => {
      const publish = vi.fn().mockResolvedValue('None');
      const provider = new AIStudioChatProvider('gemini-2.5-flash', {
        config: { apiKey: 'test-key', functionToolCallbacks: { publish } },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      for (const text of [questions, '{"functionCall":{"name":"publish","args":{}}}']) {
        http.mockResolvedValueOnce(
          Response.json({ candidates: [{ content: { parts: [{ text }] } }] }),
        );
      }

      await expect(synthesize(options)).rejects.toThrow('Expected Python code or None');
      expect(publish).not.toHaveBeenCalled();
      expect(await http.mock.calls[1][0].json()).toMatchObject({
        toolConfig: { functionCallingConfig: { mode: 'NONE' } },
      });
    });

    it('keeps shared Gemini tools from returning after dropping their selector', async () => {
      const tools = [{ functionDeclarations: [{ name: 'lookup' }, { name: 'publish' }] }];
      const provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          tools,
          tool_choice: { type: 'function', function: { name: 'lookup' } },
        },
      });
      vi.mocked(getDefaultProviders, { partial: true }).mockResolvedValue({
        synthesizeProvider: provider,
      });
      for (const text of [questions, 'None']) {
        http.mockResolvedValueOnce(
          Response.json({ candidates: [{ content: { parts: [{ text }] } }] }),
        );
      }
      await synthesize({ ...options, provider: undefined });
      const [[generate], [convert]] = http.mock.calls;
      expect((await generate.json()).tools).toMatchObject(tools);
      expect(await convert.json()).not.toHaveProperty('tools');
      expect(provider.config.tools).toEqual(tools);
    });

    it.each([
      { prompt: { id: 'pmpt_example' } },
      { input: [{ type: 'additional_tools', role: 'developer', tools: [{ type: 'web_search' }] }] },
    ])('disables hosted Responses tools during conversion with %j', async (source) => {
      const choice = { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search' }] };
      const provider = new OpenAiResponsesProvider('gpt-4o', {
        config: { apiKey: 'test-key', passthrough: { ...source, tool_choice: choice } },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      http.mockResolvedValueOnce(Response.json(createCompletedResponse(questions)));
      const conversion = createCompletedResponse('None');
      const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Notes' }] };
      http.mockResolvedValueOnce(
        Response.json({ ...conversion, output: [reasoning, ...conversion.output] }),
      );

      expect(await synthesize(options)).toEqual([{ type: 'pi', metric: 'Tone', value: 'Polite?' }]);
      const [[generate], [convert]] = http.mock.calls;
      expect(await generate.json()).toMatchObject({ ...source, tool_choice: choice });
      expect(await convert.json()).toMatchObject({ ...source, tool_choice: 'none' });
    });

    it.each(['explicit', 'default'])(
      'omits MCP servers for the %s TrueFoundry generator',
      async (kind) => {
        const mcp_servers = [{ integration_fqn: 'tenant/tools', enable_all_tools: true }];
        const tool_choice = { type: 'function' as const, function: { name: 'read' } };
        const provider = new TrueFoundryProvider('openai/gpt-4o', {
          config: { apiKey: 'test-key', mcp_servers, tool_choice },
        });
        vi.mocked(loadApiProvider).mockResolvedValue(provider);
        vi.mocked(getDefaultProviders, { partial: true }).mockResolvedValue({
          synthesizeProvider: provider,
        });
        http.mockResolvedValueOnce(Response.json(createChatCompletion(questions)));
        http.mockResolvedValueOnce(Response.json(createChatCompletion('None')));

        await synthesize({
          ...options,
          provider: kind === 'explicit' ? options.provider : undefined,
        });
        expect(provider.config).toMatchObject({ mcp_servers, tool_choice });
        const [[generate], [convert]] = http.mock.calls;
        expect(await generate.json()).toMatchObject({ mcp_servers, tool_choice });
        const body = await convert.json();
        expect(body).not.toHaveProperty('mcp_servers');
        expect(body).not.toHaveProperty('tool_choice');
      },
    );

    const tools = [{ type: 'function' as const, function: { name: 'lookup' } }];
    it.each(['OpenAI', 'Azure'])(
      'omits %s Chat tool options for text-only conversion',
      async (host) => {
        for (const settings of [
          { mcp: { enabled: true, servers: [] }, passthrough: { store: false } },
          { tools, passthrough: { store: false, parallel_tool_calls: false } },
        ]) {
          const config = { apiKey: 'test-key', reasoning_effort: 'none' as const, ...settings };
          const provider =
            host === 'OpenAI'
              ? new OpenAiChatCompletionProvider('gpt-6-sol', { config })
              : new AzureChatCompletionProvider('writer', {
                  config: { ...config, apiHost: 'models.example', modelName: 'gpt-6-sol' },
                });
          vi.mocked(loadApiProvider).mockResolvedValue(provider);
          http.mockResolvedValueOnce(Response.json(createChatCompletion(questions)));
          http.mockResolvedValueOnce(Response.json(createChatCompletion('None')));

          await synthesize(options);
          const [[generate], [convert]] = http.mock.calls.slice(-2);
          expect(await generate.json()).toMatchObject(settings.passthrough);
          const body = await convert.json();
          expect(body).toMatchObject({ store: false });
          expect(body).not.toHaveProperty('tools');
          expect(body).not.toHaveProperty('tool_choice');
          expect(body).not.toHaveProperty('parallel_tool_calls');
        }
      },
    );

    it.each([
      {
        first: 'none',
        config: { tools, passthrough: { tool_choice: 'none', parallel_tool_calls: false } },
      },
      {
        first: 'auto',
        config: { tool_choice: 'none' as const, passthrough: { tools, tool_choice: 'auto' } },
      },
    ])('keeps Chat declarations when converting from $first to none', async ({ first, config }) => {
      const provider = new OpenAiChatCompletionProvider('gpt-6-sol', {
        config: { apiKey: 'test-key', reasoning_effort: 'none', ...config },
      });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      http.mockResolvedValueOnce(Response.json(createChatCompletion(questions)));
      http.mockResolvedValueOnce(Response.json(createChatCompletion('None')));

      await synthesize(options);
      const [[generate], [convert]] = http.mock.calls;
      expect(await generate.json()).toMatchObject({ tools, tool_choice: first });
      const body = await convert.json();
      expect(body).toMatchObject({ tools, tool_choice: 'none' });
      if (first === 'none') {
        expect(body).toHaveProperty('parallel_tool_calls', false);
      }
    });
  });

  it('keeps the tool denial when clearing a passthrough allowlist', async () => {
    const config = {
      tools: [
        { type: 'function', name: 'lookup' },
        { type: 'function', name: 'publish' },
      ],
      tool_choice: 'none',
      passthrough: {
        tool_choice: { type: 'allowed_tools', tools: [{ type: 'function', name: 'lookup' }] },
      },
    };
    const provider = createMockProvider({ config });
    provider.callApi
      .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
      .mockImplementationOnce(async () => {
        // Responses spreads passthrough last, including any own undefined values.
        expect({ ...provider.config, ...provider.config.passthrough }).toMatchObject({
          tool_choice: 'none',
        });
        return { output: 'None' };
      });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await synthesize(options);
    expect(provider.config).toBe(config);
  });

  it('does not expand access to service-defined tools during conversion', async () => {
    const config = {
      tool_choice: { type: 'file_search' },
      passthrough: { tool_choice: { type: 'allowed_tools', tools: [{ name: 'lookup' }] } },
    };
    const provider = Object.assign(createMockProvider({ config }), { assistantConfig: config });
    provider.callApi
      .mockResolvedValueOnce({ output: { questions: [{ label: 'Tone', question: 'Polite?' }] } })
      .mockResolvedValueOnce({ output: 'None' });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await synthesize({ provider: 'mock-provider', prompts: ['Answer'], tests: [] });
    expect(provider.callApi.mock.calls[1][1]?.prompt?.config).toMatchObject({
      tool_choice: 'none',
      passthrough: { tool_choice: 'none' },
    });
    expect(provider.config).toBe(config);
  });

  it.each([
    {
      response: { output: 'return len(', finishReason: 'length' },
      error: /Increase the provider's output token limit/,
    },
    { response: { output: 'Cannot help', isRefusal: true }, error: /refused/ },
  ])('rejects an invalid Python conversion: $response', async ({ response, error }) => {
    const config = { max_tokens: 64 };
    const callApi = vi
      .fn<ApiProvider['callApi']>()
      .mockResolvedValueOnce({
        output: { questions: [{ label: 'Size', question: 'Is it short?' }] },
      })
      .mockResolvedValueOnce(response);
    const provider = createMockProvider({ config, callApi });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(
      synthesize({ provider: 'mock-provider', prompts: ['Answer'], tests: [] }),
    ).rejects.toThrow(error);
    expect(provider.config).toBe(config);
  });

  it('generates a Python assertion without replacing configured provider options', async () => {
    const code = "return {'pass': len(output) > 0, 'score': 1.0}";
    const config = {
      body: { input: '{{prompt}}' },
      responseFormat: { path: 'json.answer' },
      stop: ['\n'],
      max_tokens: 64,
      tools: [{ type: 'function', function: { name: 'questions' } }],
      tool_choice: { type: 'auto' },
      functionToolCallbacks: { questions: (args: string) => args },
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['questions'] } },
      thinking: { type: 'enabled', budget_tokens: 1024 },
      showThinking: true,
      response_format: { type: 'json_object' },
      format: 'json',
      output_schema: { type: 'object' },
      extra_body: {
        mcp_servers: [{ type: 'url', name: 'lookup', url: 'https://example.org/mcp' }],
        tool_choice: { type: 'auto' },
        stop_sequences: ['\n'],
        output_config: { format: { type: 'json_schema' }, effort: 'low' },
        top_k: 5,
      },
      mcp: { enabled: true },
      passthrough: {
        format: 'json',
        response_format: { type: 'json_object' },
        options: { stop: ['\n'], seed: 42 },
        tools: { functionDeclarations: [{ name: 'lookup' }] },
        parallel_tool_calls: false,
        tool_choice: { type: 'allowed_tools' },
      },
      generationConfig: {
        response_mime_type: 'application/json',
        temperature: 0,
        stopSequences: ['\n'],
      },
    };
    const callApi = vi.fn<ApiProvider['callApi']>();
    const mockProvider = createMockProvider({ config, callApi });
    callApi
      .mockResolvedValueOnce({
        output: { questions: [{ label: 'Nonempty', question: 'Does the answer contain text?' }] },
      })
      .mockImplementationOnce(async (prompt) => {
        expect(mockProvider.config).toEqual({
          body: config.body,
          responseFormat: config.responseFormat,
          functionToolCallbacks: config.functionToolCallbacks,
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
          thinking: config.thinking,
          showThinking: false,
          extra_body: { output_config: { effort: 'low' }, top_k: 5 },
          mcp: config.mcp,
          tool_choice: 'none',
          passthrough: {
            options: { seed: 42 },
            parallel_tool_calls: false,
            tool_choice: 'none',
          },
          generationConfig: { temperature: 0 },
          max_tokens: 64,
          maxTokens: 3000,
        });
        return { output: prompt + code };
      });
    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);
    const result = await synthesize({
      provider: 'mock-provider',
      prompts: ['Answer the question'],
      tests: [],
      numQuestions: 1,
      instructions: 'Only generate a nonempty-answer check.',
    });
    expect(result).toEqual([{ metric: 'Nonempty', type: 'python', value: code }]);
    expect(mockProvider.config).toBe(config);
    expect(config.tool_choice).toEqual({ type: 'auto' });
    expect(config.passthrough.format).toBe('json');
    expect(config.extra_body.output_config.format.type).toBe('json_schema');
    expect(callApi.mock.calls[0][0]).toContain('Only generate a nonempty-answer check.');
    expect(callApi.mock.calls[0][1]?.prompt?.config).toEqual({ showThinking: false });
    expect(callApi.mock.calls[1][1]?.prompt?.config).toMatchObject({
      showThinking: false,
      response_format: undefined,
      maxTokens: 3000,
    });
  });
});
