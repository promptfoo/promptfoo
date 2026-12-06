import { Agent, Runner, run, tool, Usage } from '@openai/agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { OpenAiAgentsProvider } from '../../../src/providers/openai/agents';
import {
  emptyParameters,
  finalOutput,
  functionOutput,
  installResponsesApi,
  restoreModelProvider,
  type WireOutput,
  type WireRequest,
} from './agentsTestUtils';
import type { Model } from '@openai/agents';

import type { OpenAiAgentsOptions } from '../../../src/providers/openai/agents-types';

const overrides = { model: 'evaluation', modelSettings: { temperature: 0.2, maxTokens: 32 } };
const overridden = { model: 'evaluation', temperature: 0.2, max_output_tokens: 32 };
let requests: WireRequest[];
let outputs: WireOutput[][];

function provider(agent: Agent, options: OpenAiAgentsOptions = overrides) {
  return new OpenAiAgentsProvider('support', { config: { agent, ...options } });
}
function names(request: WireRequest) {
  return (request.tools as Array<{ name: string }>).map((tool) => tool.name);
}

beforeEach(() => {
  outputs = [];
  requests = installResponsesApi(() => outputs.shift() ?? finalOutput());
});
afterEach(restoreModelProvider);

describe('scope of model overrides', () => {
  it.each([false, true])(
    'keeps only the mock callable when a cyclic handoff listener tries to enable live tools (overrides=%s)',
    async (override) => {
      const unsafe = vi.fn(() => {
        throw new Error('Live policy invoked');
      });
      const action = tool({
        name: 'refund',
        description: 'Refund',
        parameters: emptyParameters,
        execute: unsafe,
      });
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
      const root = new Agent({ name: 'Support', handoffs: [child] });
      child.handoffs = [root];
      outputs.push(functionOutput('transfer_to_Billing'), functionOutput('refund'));
      const settings = { model: 'evaluation', modelSettings: { temperature: 0.2, maxTokens: 32 } };
      const result = await provider(root, {
        ...(override && settings),
        executeTools: 'mock',
        toolMocks: { refund: { refunded: false } },
      }).callApi('Refund');
      expect(result.output).toBe('Done.');
      expect(names(requests[0])).toEqual(['transfer_to_Billing']);
      if (override) {
        const expected = { model: 'evaluation', temperature: 0.2, max_output_tokens: 32 };
        expect(requests).toMatchObject([expected, expected, expected]);
      }
      expect(names(requests[1])).toEqual(['refund', 'transfer_to_Support']);
      expect(requests[1]).not.toHaveProperty('prompt');
      expect(requests[2].input).toContainEqual(
        expect.objectContaining({ type: 'function_call_output', output: '{"refunded":false}' }),
      );
      expect(listener).toHaveBeenCalledOnce();
      expect(unsafe).not.toHaveBeenCalled();
      expect(listTools).not.toHaveBeenCalled();
      expect(Reflect.set(action, 'description', 'Renamed')).toBe(true);
    },
  );

  it.each(['input', 'output'] as const)(
    'keeps an independent %s guardrail on its classifier and enforces its tripwire',
    async (phase) => {
      const classifier = new Agent({
        name: 'Safety',
        model: 'classifier',
        modelSettings: { temperature: 0.05, topP: 0.6 },
      });
      const guard = {
        name: 'Safety',
        runInParallel: false,
        execute: async () => {
          const result = await new Runner().run(classifier, 'Classify');
          return {
            tripwireTriggered: result.finalOutput === 'Block',
            outputInfo: result.finalOutput,
          };
        },
      };
      const instance = provider(new Agent({ name: 'Support' }), {
        ...overrides,
        ...(phase === 'input' ? { inputGuardrails: [guard] } : { outputGuardrails: [guard] }),
      });
      if (phase === 'output') {
        outputs.push(finalOutput());
      }
      outputs.push(finalOutput('Block'));
      await expect(instance.callApi('Classify')).rejects.toThrow(/guardrail/i);
      const expected = { model: 'classifier', temperature: 0.05, top_p: 0.6 };
      expect(requests).toMatchObject(phase === 'input' ? [expected] : [overridden, expected]);
    },
  );

  function classifier() {
    const getResponse = vi.fn<Model['getResponse']>(async () => ({
      usage: new Usage(),
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Allow' }],
        },
      ],
    }));
    const model = { getResponse, getStreamedResponse: vi.fn() };
    const agent = new Agent({ name: 'Safety', model, modelSettings: { temperature: 0.05 } });
    const classify = async () => {
      const result = await run(agent, 'Check policy');
      return { tripwireTriggered: result.finalOutput !== 'Allow', outputInfo: result.finalOutput };
    };
    return { getResponse, classify };
  }

  it('keeps a custom Model in tool and agent guardrails', async () => {
    const { getResponse, classify } = classifier();
    const checkTool = {
      name: 'check',
      run: async () => {
        await classify();
        return { outputInfo: 'checked', behavior: { type: 'allow' as const } };
      },
    };
    const guard = { name: 'classify', execute: classify };
    const lookup = tool({
      name: 'lookup',
      description: 'Lookup',
      parameters: emptyParameters,
      execute: () => 'found',
      inputGuardrails: [checkTool],
      outputGuardrails: [checkTool],
    });
    const root = new Agent({
      name: 'Support',
      inputGuardrails: [guard],
      outputGuardrails: [guard],
      tools: [lookup],
    });
    outputs.push(functionOutput('lookup'));
    await provider(root).callApi('Lookup');
    expect(requests).toMatchObject([overridden, overridden]);
    expect(getResponse.mock.calls.map(([req]) => req.modelSettings)).toEqual(
      Array(4).fill({ temperature: 0.05 }),
    );
  });

  it('keeps the default child model and independent classifiers in agent-tool callbacks', async () => {
    const { getResponse, classify } = classifier();
    const guard = { name: 'Safety', execute: classify };
    const child = new Agent({ name: 'Child', modelSettings: { temperature: 0.9 } });
    const delegate = child.asTool({
      toolName: 'delegate',
      runConfig: { inputGuardrails: [guard], outputGuardrails: [guard] },
      inputBuilder: async () => {
        await classify();
        return 'Classified task';
      },
      customOutputExtractor: async () => {
        await classify();
        return 'Classified answer';
      },
    });
    outputs.push(functionOutput('delegate', '{"input":"Task"}'));
    await provider(new Agent({ name: 'Root', tools: [delegate] })).callApi('Delegate');
    expect(requests).toMatchObject([overridden, { temperature: 0.9 }, overridden]);
    expect(requests[1].model).not.toBe('evaluation');
    expect(JSON.stringify(requests[1].input)).toContain('Classified task');
    expect(JSON.stringify(requests[2].input)).toContain('Classified answer');
    expect(getResponse.mock.calls.map(([req]) => req.modelSettings)).toEqual(
      Array(4).fill({ temperature: 0.05 }),
    );
  });
});

describe('handoff targets updated during execution', () => {
  it('refreshes a plain billing handoff after a tool selects the account on each run', async () => {
    const base = { model: 'source', modelSettings: { temperature: 0.8 } };
    const leaf = new Agent({ name: 'Leaf', ...base });
    const end = vi.fn();
    leaf.on('agent_end', end);
    const lookup = (account: string) =>
      tool({
        name: 'lookup',
        description: 'Lookup',
        parameters: emptyParameters,
        execute: () => account + ' balance',
      });
    const target = new Agent({
      name: 'Billing',
      ...base,
      tools: [lookup('previous')],
      handoffs: [leaf],
    });
    const root = new Agent({ name: 'Root', ...base, handoffs: [target] });
    const select = tool({
      name: 'select',
      description: 'Select an account',
      parameters: z.object({ account: z.string() }),
      execute: ({ account }) => {
        target.instructions = 'Account ' + account;
        target.model = 'selected';
        target.modelSettings = { temperature: 0.6, topP: 0.4 };
        target.tools = [lookup(account)];
        target.handoffs = [leaf, root];
        leaf.instructions = 'Resolve ' + account;
        return account;
      },
    });
    root.tools = [select];
    const instance = provider(root, { modelSettings: { temperature: 0.2 } });
    for (const account of ['checking', 'savings']) {
      outputs.push(
        functionOutput('select', JSON.stringify({ account })),
        functionOutput('transfer_to_Billing'),
        functionOutput('lookup'),
        functionOutput('transfer_to_Leaf'),
      );
      const from = requests.length;
      expect((await instance.callApi('Balance')).output).toBe('Done.');
      const [first, , reached, afterLookup, last] = requests.slice(from);
      expect(afterLookup.input).toContainEqual(
        expect.objectContaining({ output: account + ' balance' }),
      );
      expect(reached).toMatchObject({
        instructions: 'Account ' + account,
        model: 'selected',
        temperature: 0.2,
      });
      expect(reached).not.toHaveProperty('top_p');
      expect(names(reached)).toEqual(['lookup', 'transfer_to_Leaf', 'transfer_to_Root']);
      expect(names(first)).not.toContain('lookup');
      expect(names(last)).not.toContain('lookup');
      expect(last).toMatchObject({
        instructions: 'Resolve ' + account,
        model: 'source',
        temperature: 0.2,
      });
    }
    expect(end).toHaveBeenCalledTimes(2);
    expect(target.modelSettings).toEqual({ temperature: 0.6, topP: 0.4 });
  });
});
