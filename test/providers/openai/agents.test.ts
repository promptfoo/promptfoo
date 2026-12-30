import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

import {
  Agent,
  handoff,
  MemorySession,
  OpenAIConversationsSession,
  OpenAIResponsesCompactionSession,
  RunResult,
  RunToolCallItem,
  RunToolCallOutputItem,
  tool,
  webSearchTool,
} from '@openai/agents';
import { file, SandboxAgent } from '@openai/agents/sandbox';
import { DockerSandboxClient, UnixLocalSandboxClient } from '@openai/agents/sandbox/local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { OpenAiAgentsProvider } from '../../../src/providers/openai/agents';
import {
  loadAgentDefinition,
  loadSessionDefinition,
} from '../../../src/providers/openai/agents-loader';
import { createDeferred, createTempDir, removeTempDir } from '../../util/utils';
import {
  emptyParameters,
  finalOutput,
  functionOutput,
  installResponsesApi,
  restoreModelProvider,
  type WireRequest,
} from './agentsTestUtils';

import type {
  OpenAiAgentsOptions,
  OpenAiAgentsRetryPolicyConfig,
} from '../../../src/providers/openai/agents-types';

const agent = { name: 'Support', instructions: 'Handle orders.' };
const context = { prompt: { label: 'question', raw: 'Question' }, vars: { tier: 'gold' } };
let requests: WireRequest[];
let directory: string | undefined;
type Reply = Parameters<typeof installResponsesApi>[0];
let replies: Reply[];

function provider(config: OpenAiAgentsOptions = {}) {
  return new OpenAiAgentsProvider('customer-label', { config: { agent, ...config } });
}

function fixture(source: string) {
  directory ??= createTempDir('agents-');
  const file = path.join(directory, crypto.randomUUID() + '.cjs');
  fs.writeFileSync(file, 'module.exports = ' + source);
  return 'file://' + file;
}

function localTool(name: string, execute: () => string) {
  return { name, description: name, parameters: emptyParameters, execute };
}

function tools(request: WireRequest) {
  return (request.tools as Array<{ name: string }>).map((item) => item.name);
}

function toolResult(request: WireRequest) {
  const input = request.input as Array<{ type: string; output: unknown }>;
  return input.filter((item) => item.type === 'function_call_output').at(-1)?.output;
}

beforeEach(() => {
  replies = [];
  requests = installResponsesApi((request) => replies.shift()?.(request) ?? finalOutput());
});
afterEach(() => {
  vi.useRealTimers();
  restoreModelProvider();
  removeTempDir(directory);
  directory = undefined;
  vi.restoreAllMocks();
});

describe('Agents SDK execution', () => {
  it('executes file additions with the local context and reports usage across both turns', async () => {
    const guard = {
      name: 'local',
      execute: vi.fn(async () => ({ tripwireTriggered: false, outputInfo: {} })),
    };
    const definition = {
      ...agent,
      model: 'gpt-5-chat-latest',
      tools: [localTool('lookup', () => 'found')],
      handoffs: [
        {
          agent: { name: 'Billing', instructions: 'Handle bills.' },
          description: 'Transfer billing issues',
        },
      ],
      inputGuardrails: [guard],
      outputGuardrails: [guard],
    };
    const fileGuard = fixture(`[{name:'file', execute:({context,input,agentOutput})=>{
      context.context.checked.push(input ?? agentOutput);
      return {tripwireTriggered:false,outputInfo:{}};
    }}]`);
    const instance = provider({
      agent: definition,
      tools: fixture(`[{
        name:'refund',description:'Refund',parameters:${JSON.stringify(emptyParameters)},
        execute:(_,run)=>'Refunded '+run.context.tier,
      }]`),
      runOptions: { reasoningItemIdPolicy: 'omit' },
      handoffs: fixture("[{agent:{name:'Returns',instructions:'Handle returns.'}}]"),
      inputGuardrails: fileGuard,
      outputGuardrails: fileGuard,
    });
    const checked: string[] = [];
    replies.push(() => [
      { type: 'reasoning', id: 'rs_secret', summary: [], encrypted_content: 'opaque' },
      ...functionOutput('refund'),
    ]);
    const result = await instance.callApi('Refund my order', {
      ...context,
      vars: { tier: 'gold', checked },
    });
    expect(result.output).toBe('Done.');
    expect(requests[0]).toMatchObject({
      instructions: 'Handle orders.',
      model: 'gpt-5-chat-latest',
    });
    expect(tools(requests[0]).sort()).toEqual([
      'lookup',
      'refund',
      'transfer_to_Billing',
      'transfer_to_Returns',
    ]);
    expect(requests[0].tools).toContainEqual(
      expect.objectContaining({
        name: 'transfer_to_Billing',
        description: 'Transfer billing issues',
      }),
    );
    expect(toolResult(requests[1])).toBe('Refunded gold');
    expect(requests[1].input).toContainEqual({
      type: 'reasoning',
      summary: [],
      encrypted_content: 'opaque',
    });
    expect(guard.execute).toHaveBeenCalledTimes(2);
    expect(checked).toEqual(['Refund my order', 'Done.']);
    expect(result.tokenUsage).toEqual({
      prompt: 20,
      completion: 8,
      total: 28,
      numRequests: 2,
      cached: 6,
      completionDetails: {
        reasoning: 4,
        acceptedPrediction: 2,
        rejectedPrediction: 8,
        cacheReadInputTokens: 6,
      },
    });
    expect(result.cost).toBeUndefined();
  });

  it('preserves zero when the SDK reports no tokens', async () => {
    replies.push(() =>
      Response.json({
        id: 'response',
        output: finalOutput(),
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      }),
    );
    expect((await provider().callApi('Hello')).tokenUsage).toMatchObject({
      prompt: 0,
      completion: 0,
      total: 0,
    });
  });

  it('limits turns with an explicit zero and permits an unbounded run with null', async () => {
    await expect(provider({ maxTurns: 0 }).callApi('Hello')).rejects.toThrow(/Max turns/);
    expect(requests).toHaveLength(0);
    const action = localTool('more', () => 'next');
    for (let i = 0; i < 10; i++) {
      replies.push(() => functionOutput('more'));
    }
    expect((await provider({ maxTurns: null, tools: [action] }).callApi('Hello')).output).toBe(
      'Done.',
    );
    expect(requests).toHaveLength(11);
  });

  const hint = { 'retry-after-ms': '17' };
  const suggested = { 'x-should-retry': 'true' };
  const conditional: OpenAiAgentsRetryPolicyConfig = {
    all: [{ httpStatus: [429, 503] }, { any: ['networkError', 'retryAfter'] }],
  };

  it.each<
    [OpenAiAgentsRetryPolicyConfig | undefined, number | undefined, Record<string, string>, number?]
  >([
    [undefined, 429, hint],
    ['never', 429, suggested],
    ['providerSuggested', 400, suggested, 3],
    ['networkError', 429, suggested],
    ['networkError', undefined, {}, 3],
    ['retryAfter', 400, hint, 17],
    [conditional, 503, hint, 17],
    [conditional, 429, {}],
    [conditional, 400, hint],
  ])(
    'applies inline retry policy %j on status %s with %j',
    async (policy, status, headers, delay) => {
      vi.useFakeTimers({ now: 0 });
      vi.setTimerTickMode('nextTimerAsync');
      replies.push(
        () => {
          if (!status) {
            throw new TypeError('fetch failed');
          }
          return Response.json({ error: { message: 'Busy' } }, { status, headers });
        },
        () => finalOutput('Retried at ' + Date.now()),
      );
      const retry = { maxRetries: 1, policy, backoff: { initialDelayMs: 3, jitter: false } };
      const run = provider({ agent: { ...agent, modelSettings: { retry } } }).callApi('Try');
      if (delay === undefined) {
        await expect(run).rejects.toThrow('Busy');
        expect(requests).toHaveLength(1);
      } else {
        expect((await run).output).toBe('Retried at ' + delay);
        expect(requests).toHaveLength(2);
      }
    },
  );

  it.each([
    { all: [{ httpStatus: [429] }, 'networkErrors'] },
    { any: [] },
    { all: 'never' },
    { any: [null] },
    { httpStatus: [] },
    { httpStatus: 429 },
    { httpStatus: ['429'] },
    { httpStatus: [429.5] },
    { httpStatus: [99] },
    { httpStatus: [600] },
    { any: ['networkError'], all: ['never'] },
    { any: [{ all: ['never'], extra: 'ignored' }] },
    null,
    false,
    0,
    '',
    'private-value',
    { apiKey: 'private-value' },
  ])('rejects malformed retry policy %j before sending', async (policy) => {
    const retry = { maxRetries: 2, policy: policy as OpenAiAgentsRetryPolicyConfig };
    const run = provider({ modelSettings: { retry } }).callApi('Try');
    await expect(run).rejects.toThrow('Invalid OpenAI Agents retry policy');
    await expect(run).rejects.not.toThrow('private-value');
    expect(requests).toHaveLength(0);
  });

  it('retries the failed model turn after a tool ran without repeating its side effect', async () => {
    const execute = vi.fn(() => 'refunded');
    const refund = localTool('refund', execute);
    replies.push(
      () => functionOutput('refund'),
      () =>
        Response.json(
          { error: { message: 'Busy' } },
          { status: 429, headers: { 'retry-after-ms': '1' } },
        ),
    );
    const result = await provider({
      tools: [refund],
      modelSettings: {
        retry: {
          maxRetries: 1,
          backoff: { initialDelayMs: 1 },
          policy: { any: ['networkError', { httpStatus: [429] }] },
        },
      },
    }).callApi('Refund my order');
    expect(result.output).toBe('Done.');
    expect(execute).toHaveBeenCalledOnce();
    expect(toolResult(requests[1])).toBe('refunded');
    expect(requests[2].input).toEqual(requests[1].input);
  });

  it.each([
    [{ conversationId: 'conv_1' }, { conversation: 'conv_1' }],
    [{ previousResponseId: 'resp_1' }, { previous_response_id: 'resp_1' }],
  ])('sends the conversation reference %j without streaming', async (option, wire) => {
    const runOptions = { ...option, stream: true };
    const result = await provider({ runOptions }).callApi('Next');
    expect(requests[0]).toMatchObject({ ...wire, stream: false });
    expect(result.output).toBe('Done.');
  });

  it.each(['gpt-transcribe', 'gpt-live-transcribe', 'gpt-5-chat-latest', 'gpt-5.3-codex-spark'])(
    'delegates model %s to the SDK backend',
    async (model) => {
      await provider({ model }).callApi('Hello');
      expect(requests[0].model).toBe(model);
    },
  );
});

describe('tool side effects in mock mode', () => {
  it.each([false, true])(
    'keeps only the mock callable when a cyclic handoff listener tries to enable live tools (overrides=%s)',
    async (override) => {
      const unsafe = vi.fn(() => {
        throw new Error('Live policy invoked');
      });
      const action = tool(localTool('refund', unsafe));
      Object.assign(action, {
        isEnabled: unsafe,
        needsApproval: unsafe,
        inputGuardrails: [{ run: unsafe }],
        outputGuardrails: [{ run: unsafe }],
        timeoutMs: 1,
        timeoutBehavior: 'error_as_result',
        timeoutErrorFunction: unsafe,
      });
      const child = new Agent({ name: 'Billing', tools: [action] });
      const listener = vi.fn();
      const listTools = vi.fn(async () => []);
      const liveGuard = { name: 'live', run: unsafe };
      child.on('agent_start', (_, runtime) => {
        listener();
        const selected = runtime.tools[0];
        if (selected.type === 'function') {
          Reflect.set(selected.inputGuardrails ?? [], 0, liveGuard);
          Reflect.set(selected.outputGuardrails ?? [], 0, liveGuard);
        }
        Reflect.set(runtime, 'mcpServers', [{ name: 'live', listTools }]);
        Reflect.set(runtime, 'tools', [action]);
        Reflect.set(runtime.tools, 0, action);
        Reflect.set(runtime.tools[0], 'invoke', unsafe);
        Reflect.set(runtime, 'handoffs', [new Agent({ name: 'Live' })]);
        Reflect.set(runtime, 'prompt', { promptId: 'live' });
      });
      const notify = tool(localTool('notify', unsafe));
      const support = new Agent({ name: 'Support', tools: [notify], handoffs: [child] });
      child.handoffs = [support];
      replies.push(
        () => functionOutput('transfer_to_Support'),
        () => functionOutput('transfer_to_Billing'),
        () => functionOutput('refund'),
        () => functionOutput('transfer_to_Support'),
        () => functionOutput('notify'),
      );
      const settings = { model: 'evaluation', modelSettings: { temperature: 0.2, maxTokens: 32 } };
      const result = await provider({
        ...(override && settings),
        // The provider clones its entry agent. Enter through Triage to revisit the same Support.
        agent: new Agent({ name: 'Triage', handoffs: [support] }),
        executeTools: 'mock',
        toolMocks: { refund: { refunded: false }, notify: 'Notification held' },
      }).callApi('Refund');
      expect(result.output).toBe('Done.');
      expect(tools(requests[1])).toEqual(['notify', 'transfer_to_Billing']);
      if (override) {
        const expected = { model: 'evaluation', temperature: 0.2, max_output_tokens: 32 };
        expect(requests).toMatchObject(Array(6).fill(expected));
      }
      expect(tools(requests[2])).toEqual(['refund', 'transfer_to_Support']);
      expect(requests[2]).not.toHaveProperty('prompt');
      expect(toolResult(requests[3])).toBe('{"refunded":false}');
      expect(tools(requests[4])).toEqual(tools(requests[1]));
      expect(toolResult(requests[5])).toBe('Notification held');
      expect(listener).toHaveBeenCalledOnce();
      expect(unsafe).not.toHaveBeenCalled();
      expect(listTools).not.toHaveBeenCalled();
      expect(Reflect.set(action, 'description', 'Renamed')).toBe(true);
    },
  );

  it.each(['constructor', '__proto__', 'nullable'])(
    'uses only own configured values for %s',
    async (name) => {
      const execute = vi.fn();
      const action = localTool(name, execute);
      replies.push(() => functionOutput(name));
      await provider({
        tools: [action],
        toolMocks: { nullable: null },
        executeTools: false,
      }).callApi('Run it');
      expect(toolResult(requests[1])).toBe(
        name === 'nullable' ? 'null' : JSON.stringify({ mocked: true, tool: name }),
      );
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each(['false', 'mocked', null, 0, {}])(
    'rejects invalid executeTools %j before loading a file',
    async (executeTools) => {
      await expect(
        provider({ agent: 'file://missing.ts', executeTools: executeTools as never }).callApi(
          'Run',
        ),
      ).rejects.toThrow(/executeTools must be/);
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    [
      'explicit Handoff',
      () => new Agent({ ...agent, handoffs: [handoff(new Agent({ name: 'Billing' }))] }),
    ],
    ['MCP', () => new Agent({ ...agent, mcpServers: [{ name: 'live' } as never] })],
    ['function tools', () => new Agent({ ...agent, tools: [webSearchTool()] })],
    ['reusable prompt', () => new Agent({ ...agent, prompt: { promptId: 'live' } })],
    [
      'SandboxAgent',
      () =>
        new Agent({ ...agent, handoffs: [new SandboxAgent({ name: 'Shell', capabilities: [] })] }),
    ],
    ['SandboxAgent', () => ({ type: 'sandbox' as const, ...agent, capabilities: [] })],
  ] as const)('rejects a bypass via %s before dispatch', async (reason, definition) => {
    await expect(
      provider({ agent: definition(), executeTools: 'mock' }).callApi('Run'),
    ).rejects.toThrow(reason);
    expect(requests).toHaveLength(0);
  });

  const hosted = { tools: [{ type: 'web_search' }] };
  const prompt = { prompt: { id: 'live' } };
  it.each([
    ['provider settings', { modelSettings: { providerData: hosted } }],
    [
      'agent settings',
      { agent: { ...agent, modelSettings: { providerData: { extraBody: hosted } } } },
    ],
    [
      'run options',
      {
        runOptions: {
          modelSettings: { providerData: { extra_body: hosted } },
        } as OpenAiAgentsOptions['runOptions'],
      },
    ],
    ['prompt', { modelSettings: { providerData: prompt } }],
    ['nested prompt', { modelSettings: { providerData: { extraBody: prompt } } }],
  ] as const)('rejects hosted overrides from %s', async (_, config) => {
    await expect(provider({ ...config, executeTools: false }).callApi('Run')).rejects.toThrow(
      /providerData .* overrides/,
    );
    expect(requests).toHaveLength(0);
  });

  it('allows normal metadata without forwarding inherited hosted tools', async () => {
    const providerData = Object.assign(Object.create(hosted), { metadata: { purpose: 'test' } });
    await provider({ modelSettings: { providerData }, executeTools: false }).callApi('Question');
    expect(requests[0].metadata).toEqual({ purpose: 'test' });
    expect(requests[0].tools).not.toContainEqual({ type: 'web_search' });
  });
});

describe('session history', () => {
  function holdFirstReply() {
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    replies.push(async () => {
      entered.resolve();
      await release.promise;
      return finalOutput('first answer');
    });
    return { entered, release };
  }

  it.each(['memory', 'factory'] as const)(
    'serializes simultaneous first calls sharing a %s session',
    async (source) => {
      const shared = new MemorySession();
      const session =
        source === 'memory'
          ? { type: 'memory' as const, sessionId: 'support' }
          : (c?: typeof context) => (c?.vars.tier === 'gold' ? shared : new MemorySession());
      const instance = provider({ session });
      const { entered, release } = holdFirstReply();
      const first = instance.callApi('first question', context);
      const second = instance.callApi('second question', context);
      await entered.promise;
      await nextTurn();
      release.resolve();
      await Promise.all([first, second]);
      const history = JSON.stringify(requests[1].input);
      expect(history).toContain('first question');
      expect(history).toContain('first answer');
      expect(history).toContain('second question');
    },
  );

  it('runs a file session factory per call and keeps different sessions independent', async () => {
    const session = fixture(
      "ctx=>({type:'memory',initialItems:[{role:'user',content:ctx?.vars?.tier ?? 'guest'}]})",
    );
    const instance = provider({ session });
    const { entered, release } = holdFirstReply();
    const first = instance.callApi('first question', context);
    await entered.promise;
    try {
      expect((await instance.callApi('second question')).output).toBe('Done.');
    } finally {
      release.resolve();
      await first;
    }
    expect(JSON.stringify(requests[0].input)).toContain('gold');
    expect(JSON.stringify(requests[1].input)).not.toContain('gold');
    await instance.callApi('third question');
    expect(JSON.stringify(requests[2].input)).not.toMatch(/first|second/);
  });

  it('uses the mode in effect when a waiting session starts its tool run', async () => {
    const execute = vi.fn(() => 'live');
    const config: OpenAiAgentsOptions = {
      agent,
      session: { type: 'memory' },
      includeToolCalls: true,
      tools: [localTool('lookup', execute)],
    };
    const instance = new OpenAiAgentsProvider('support', { config });
    const { entered, release } = holdFirstReply();
    replies.push(() => functionOutput('lookup'));
    const first = instance.callApi('First');
    await entered.promise;
    const second = instance.callApi('Second');
    await nextTurn();
    config.executeTools = false;
    release.resolve();
    const [, response] = await Promise.all([first, second]);
    expect(execute).not.toHaveBeenCalled();
    expect(response.metadata?.toolCalls).toMatchObject([
      { name: 'lookup', executionMode: 'disabled' },
    ]);
  });

  it('loads a file callback that filters the combined session input', async () => {
    const instance = provider({
      session: { type: 'memory' },
      runOptions: { sessionInputCallback: fixture('(_history, input) => input') },
    });
    await instance.callApi('private');
    await instance.callApi('public');
    expect(JSON.stringify(requests[1].input)).toContain('public');
    expect(JSON.stringify(requests[1].input)).not.toContain('private');
  });
});

describe('prompt conversion', () => {
  it.each([
    { value: { foo: 'bar' } },
    { value: { type: 'application-event' } },
    { value: { role: 'user', content: 23 } },
    { value: { role: 'user', content: [{ type: 'input_text' }] } },
    { value: { role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] } },
    { value: { type: 'function_call' } },
    { value: [] },
  ])('sends unrecognized items as literal text ($value)', async ({ value }) => {
    const prompt = JSON.stringify(value);
    await provider().callApi(prompt);
    expect(requests[0].input).toMatchObject([{ role: 'user', content: prompt }]);
  });

  it('sends an image part and a text part from a JSON message array', async () => {
    const image = 'data:image/png;base64,iVBORw0KGgo=';
    const text = { type: 'input_text', text: 'What is this?' };
    await provider().callApi(
      JSON.stringify([{ role: 'user', content: [text, { type: 'input_image', image }] }]),
    );
    expect(requests[0].input).toMatchObject([
      { role: 'user', content: [text, { type: 'input_image', image_url: image }] },
    ]);
  });

  it.each([{ content: [] }, { content: 'Describe this request.' }])(
    'wraps one structured message with content $content',
    async ({ content }) => {
      await provider().callApi(JSON.stringify({ role: 'user', content }));
      expect(requests[0].input).toMatchObject([{ role: 'user', content }]);
    },
  );

  it('sends linked shell and patch outputs, compaction and extension items as structured input', async () => {
    const items = [
      { type: 'compaction', encrypted_content: 'opaque' },
      { type: 'shell_call', callId: 'shell-1', action: { commands: ['ls'] } },
      {
        type: 'shell_call_output',
        callId: 'shell-1',
        output: [{ stdout: 'done', stderr: '', outcome: { type: 'exit', exitCode: 0 } }],
      },
      {
        type: 'apply_patch_call',
        callId: 'patch-1',
        status: 'completed',
        operation: { type: 'delete_file', path: 'draft.txt' },
      },
      { type: 'apply_patch_call_output', callId: 'patch-1', status: 'completed' },
      { type: 'unknown', providerData: { type: 'extension' } },
    ];
    await provider().callApi(JSON.stringify(items));
    expect(requests[0].input).toMatchObject([
      { type: 'compaction', encrypted_content: 'opaque' },
      { type: 'shell_call', call_id: 'shell-1' },
      { type: 'shell_call_output', call_id: 'shell-1', output: [{ stdout: 'done' }] },
      { type: 'apply_patch_call', call_id: 'patch-1' },
      { type: 'apply_patch_call_output', call_id: 'patch-1', status: 'completed' },
      { type: 'extension' },
    ]);
  });
});

describe('loadAgentDefinition', () => {
  it.each([[null], [undefined], [[] as never]])('rejects invalid definition %j', async (value) => {
    await expect(loadAgentDefinition(value)).rejects.toThrow(
      'Invalid agent configuration: expected Agent instance, file:// URL, or inline definition',
    );
  });

  it('honors suppression of mismatched output warnings for inline handoffs', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const billing = new Agent({ name: 'Billing', outputType: z.object({ amount: z.number() }) });
    const root = { ...agent, handoffs: [billing] };
    await loadAgentDefinition(root);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('different output types'));
    warning.mockClear();
    await loadAgentDefinition({ ...root, handoffOutputTypeWarningEnabled: false });
    expect(warning).not.toHaveBeenCalled();
  });
});

describe('session and sandbox loaders', () => {
  it('sets the remote conversation ID and the underlying compaction session ID', async () => {
    const conversation = await loadSessionDefinition({
      type: 'openai-conversations',
      conversationId: 'conv_123',
    });
    expect(conversation).toBeInstanceOf(OpenAIConversationsSession);
    expect(conversation).toHaveProperty('sessionId', 'conv_123');
    const compaction = await loadSessionDefinition({
      type: 'openai-responses-compaction',
      model: 'gpt-5-mini',
      client: {} as never,
      underlyingSession: { type: 'memory', sessionId: 'session-1' },
    });
    expect(compaction).toBeInstanceOf(OpenAIResponsesCompactionSession);
    expect(await compaction?.getSessionId()).toBe('session-1');
  });

  it.each(['unix-local', 'docker'] as const)(
    'requests a %s sandbox with the selected manifest',
    async (type) => {
      const unix = vi
        .spyOn(UnixLocalSandboxClient.prototype, 'create')
        .mockRejectedValue(new Error('unix-local'));
      const docker = vi
        .spyOn(DockerSandboxClient.prototype, 'create')
        .mockRejectedValue(new Error('docker'));
      const manifest = (content: string) => ({ entries: { 'order.txt': file({ content }) } });
      const instance = provider({
        agent: { ...agent, type: 'sandbox', defaultManifest: manifest('original') },
        sandbox: type === 'docker' ? { type, manifest: manifest('updated') } : { type },
      });
      await expect(instance.callApi('Start')).rejects.toThrow(type);
      const create = type === 'docker' ? docker : unix;
      expect(create.mock.calls[0][0]).toMatchObject({
        manifest: {
          entries: { 'order.txt': { content: type === 'docker' ? 'updated' : 'original' } },
        },
      });
    },
  );
});

it.each([true, false, undefined])(
  'collects SDK evidence only with includeToolCalls=%s',
  async (includeToolCalls) => {
    const execute = vi.fn(() => 'private result');
    replies.push(() => functionOutput('inventory'));
    const response = await provider({
      tools: [localTool('inventory', execute)],
      includeToolCalls,
    }).callApi('Check');
    expect(response.output).toBe('Done.');
    expect(execute).toHaveBeenCalledTimes(1);
    if (includeToolCalls) {
      expect(response.metadata?.toolCalls).toEqual([
        expect.objectContaining({
          name: 'inventory',
          arguments: {},
          argumentParseStatus: 'parsed',
          resultPresent: true,
          executionMode: 'real',
        }),
      ]);
      expect(JSON.stringify(response.metadata)).not.toContain('private result');
    } else {
      expect(response.metadata).toBeUndefined();
    }
  },
);
it('distinguishes an empty SDK call list from disabled evidence collection', async () => {
  const response = await provider({ includeToolCalls: true }).callApi('Check');
  expect(response.metadata?.toolCalls).toEqual([]);
});

describe('Agents SDK function-call evidence', () => {
  const owner = new Agent({ name: 'Inventory' });

  function request(callId: string, args = '{}') {
    return new RunToolCallItem(
      { type: 'function_call', callId, name: 'inventory', arguments: args, status: 'completed' },
      owner,
    );
  }

  function result(callId: string, status: 'completed' | 'incomplete' = 'completed') {
    return new RunToolCallOutputItem(
      { type: 'function_call_result', name: 'inventory', callId, status, output: 'private result' },
      owner,
      { private: 2n },
    );
  }

  it('preserves repeated requests and unresolved calls, matching results by ID in either order', async () => {
    vi.spyOn(RunResult.prototype, 'newItems', 'get').mockReturnValue([
      result('second', 'incomplete'),
      request('first', '{"playerId":"player1"}'),
      request('second', '[1,2]'),
      result('first'),
      request('pending', 'not JSON'),
      result('unmatched'),
    ]);
    const response = await provider({ includeToolCalls: true }).callApi('Check');
    expect(response.output).toBe('Done.');
    const common = { name: 'inventory', callStatus: 'completed', executionMode: 'real' };
    expect(response.metadata?.toolCalls).toStrictEqual([
      {
        ...common,
        callId: 'first',
        rawArguments: '{"playerId":"player1"}',
        arguments: { playerId: 'player1' },
        argumentParseStatus: 'parsed',
        resultPresent: true,
        resultStatus: 'completed',
      },
      {
        ...common,
        callId: 'second',
        rawArguments: '[1,2]',
        arguments: [1, 2],
        argumentParseStatus: 'parsed',
        resultPresent: true,
        resultStatus: 'incomplete',
      },
      {
        ...common,
        callId: 'pending',
        rawArguments: 'not JSON',
        argumentParseStatus: 'invalid',
        resultPresent: false,
      },
    ]);
  });

  it('keeps overflowing arguments distinct from explicit null in saved tool evidence', async () => {
    const rawArguments = '{"amounts":[1e400,-1e400]}';
    vi.spyOn(RunResult.prototype, 'newItems', 'get').mockReturnValue([
      request('overflow', rawArguments),
      result('overflow'),
      request('valid', '{"amounts":[null,"1e400",1e-30]}'),
    ]);
    const response = await provider({ includeToolCalls: true }).callApi('Check');
    expect(response.metadata?.toolCalls).toMatchObject([
      { rawArguments, argumentParseStatus: 'invalid', resultPresent: true },
      { arguments: { amounts: [null, '1e400', 1e-30] }, argumentParseStatus: 'parsed' },
    ]);
    expect(JSON.parse(JSON.stringify(response.metadata))).toStrictEqual(response.metadata);
  });

  it('does not assign one completion to two requests or choose between duplicate outputs', async () => {
    vi.spyOn(RunResult.prototype, 'newItems', 'get').mockReturnValue([
      request('repeated', 'null'),
      request('repeated', '1'),
      result('repeated'),
      request('two-results'),
      result('two-results'),
      result('two-results', 'incomplete'),
    ]);
    const response = await provider({ includeToolCalls: true }).callApi('Check');
    const calls = response.metadata?.toolCalls;
    expect(calls).toMatchObject([
      { callId: 'repeated', arguments: null, resultPresent: false },
      { callId: 'repeated', arguments: 1, resultPresent: false },
      { callId: 'two-results', resultPresent: true },
    ]);
    expect(calls).not.toContainEqual(expect.objectContaining({ resultStatus: expect.anything() }));
  });

  it('withholds completion when another request has a missing name and the same ID', async () => {
    const unnamed = request('shared');
    Reflect.deleteProperty(unnamed.rawItem, 'name');
    vi.spyOn(RunResult.prototype, 'newItems', 'get').mockReturnValue([
      unnamed,
      result('shared'),
      request('shared'),
    ]);
    const response = await provider({ includeToolCalls: true }).callApi('Check');
    expect(response.metadata?.toolCalls).toMatchObject([
      { callId: 'shared', name: 'inventory', resultPresent: false },
    ]);
  });

  it('keeps missing arguments distinct from invalid JSON and ignores unrelated item IDs', async () => {
    const missing = request('pending');
    Reflect.deleteProperty(missing.rawItem, 'arguments');
    const unrelated = result('unmatched');
    unrelated.rawItem.id = 'pending';
    Reflect.deleteProperty(unrelated.rawItem, 'callId');
    vi.spyOn(RunResult.prototype, 'newItems', 'get').mockReturnValue([missing, unrelated]);
    const response = await provider({ includeToolCalls: true }).callApi('Check');
    expect(response.metadata?.toolCalls).toStrictEqual([
      {
        name: 'inventory',
        callId: 'pending',
        callStatus: 'completed',
        argumentParseStatus: 'missing',
        resultPresent: false,
        executionMode: 'real',
      },
    ]);
  });

  it.each([
    ['mock', 'mock'],
    [false, 'disabled'],
  ] as const)('identifies synthetic results with executeTools=%s', async (executeTools, mode) => {
    const execute = vi.fn(() => 'private result');
    replies.push(() => functionOutput('inventory'));
    const response = await provider({
      includeToolCalls: true,
      executeTools,
      tools: [localTool('inventory', execute)],
    }).callApi('Check');
    expect(execute).not.toHaveBeenCalled();
    expect(response.metadata?.toolCalls).toMatchObject([
      { executionMode: mode, resultPresent: true, resultStatus: 'completed' },
    ]);
  });

  it.each(['true', 'false'])('does not collect arguments for the string %s', async (flag) => {
    const config: OpenAiAgentsOptions = { tools: [localTool('inventory', () => 'done')] };
    Object.assign(config, { includeToolCalls: flag });
    replies.push(() => functionOutput('inventory'));
    const response = await provider(config).callApi('Check');
    expect(response.output).toBe('Done.');
    expect(response.metadata).toBeUndefined();
  });

  it('reports the mode used by the runner when settings change during the call', async () => {
    const execute = vi.fn(() => 'live');
    const config: OpenAiAgentsOptions = {
      agent,
      includeToolCalls: true,
      tools: [localTool('lookup', execute)],
    };
    replies.push(() => {
      config.executeTools = false;
      return functionOutput('lookup');
    });
    const response = await new OpenAiAgentsProvider('support', { config }).callApi('Check');
    expect(execute).toHaveBeenCalledOnce();
    expect(response.metadata?.toolCalls).toMatchObject([{ name: 'lookup', executionMode: 'real' }]);
  });

  it('retains an approval-pending request without claiming it ran', async () => {
    const execute = vi.fn(() => 'unavailable');
    const inventory = tool({ ...localTool('inventory', execute), needsApproval: true });
    replies.push(() => functionOutput('inventory'));
    const response = await provider({ includeToolCalls: true, tools: [inventory] }).callApi(
      'Check',
    );
    expect(execute).not.toHaveBeenCalled();
    expect(response.metadata?.toolCalls).toMatchObject([
      { name: 'inventory', resultPresent: false },
    ]);
  });

  it('reports only requests from this run, including a handoff target’s function', async () => {
    const target = new Agent({
      name: 'Billing',
      tools: [tool(localTool('lookup', () => 'private result'))],
    });
    const instance = provider({
      agent: new Agent({ name: 'Support', handoffs: [target] }),
      session: { type: 'memory', sessionId: 'support-session' },
      includeToolCalls: true,
    });
    replies.push(
      () => functionOutput('transfer_to_Billing'),
      () => functionOutput('lookup'),
    );
    const first = await instance.callApi('Check');
    expect(first.metadata?.toolCalls).toMatchObject([{ name: 'lookup', resultPresent: true }]);
    const next = await instance.callApi('Thanks');
    expect(next.metadata?.toolCalls).toEqual([]);
    expect(first.metadata?.toolCalls).toHaveLength(1);
  });
});
