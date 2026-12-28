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
      expect(requests.at(-1)).not.toHaveProperty('max_output_tokens');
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
    expect(requests[1]).not.toHaveProperty('max_output_tokens');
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
