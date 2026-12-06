import fs from 'node:fs';
import path from 'node:path';

import { Agent, Handoff, handoff, tool } from '@openai/agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { OpenAiAgentsProvider } from '../../../src/providers/openai/agents';
import { createTempDir, removeTempDir } from '../../util/utils';
import {
  emptyParameters,
  finalOutput,
  functionOutput,
  installResponsesApi,
  restoreModelProvider,
  type WireRequest,
} from './agentsTestUtils';

import type { OpenAiAgentsOptions } from '../../../src/providers/openai/agents-types';

const reusablePrompt = {
  promptId: 'pmpt_tool_provenance',
  version: '7',
  variables: { destination: 'Paris' },
};
const wirePrompt = {
  id: reusablePrompt.promptId,
  version: reusablePrompt.version,
  variables: reusablePrompt.variables,
};
const overrideSettings = { temperature: 0.6, maxTokens: 29 };
type ToolState = 'omitted' | 'explicit-empty';

function planner(state: ToolState) {
  return {
    name: 'Leaf',
    instructions: 'Plan a visit.',
    prompt: reusablePrompt,
    model: 'source-model',
    modelSettings: { temperature: 0.15, maxTokens: 17 },
    ...(state === 'explicit-empty' ? { tools: [] } : {}),
  };
}

function plan(agent: OpenAiAgentsOptions['agent'], options: OpenAiAgentsOptions = {}) {
  return new OpenAiAgentsProvider('planner', {
    config: { agent, model: 'override', modelSettings: overrideSettings, ...options },
  }).callApi('Plan');
}

function expectPlanner(request: WireRequest, state: ToolState) {
  expect(request).toMatchObject({
    prompt: wirePrompt,
    model: 'override',
    temperature: 0.6,
    max_output_tokens: 29,
  });
  expect(request.tools).toEqual(state === 'explicit-empty' ? [] : undefined);
}

describe('OpenAiAgentsProvider tool provenance', () => {
  let directory: string | undefined;
  let requests: WireRequest[];
  let actions: string[];

  beforeEach(() => {
    actions = [];
    requests = installResponsesApi((request) => {
      const name = actions.shift();
      const tools = request.tools as Array<{ name: string }> | undefined;
      return name && tools?.some((t) => t.name === name) ? functionOutput(name) : finalOutput();
    });
  });

  afterEach(() => {
    restoreModelProvider();
    removeTempDir(directory);
    directory = undefined;
  });

  function exportedAgent(definition: object) {
    directory = createTempDir('agents-');
    const file = path.join(directory, 'agent.mjs');
    const sdk = import.meta.resolve('@openai/agents');
    fs.writeFileSync(
      file,
      `import { Agent } from ${JSON.stringify(sdk)}; export default new Agent(${JSON.stringify(definition)});`,
    );
    return 'file://./agent.mjs';
  }

  it.each([false, 'mock'] as const)(
    'still rejects reusable prompts before transport when executeTools is %s',
    async (executeTools) => {
      const provider = new OpenAiAgentsProvider('workflow-label', {
        config: {
          agent: {
            name: 'Reusable workflow',
            instructions: 'Follow the reusable workflow.',
            prompt: reusablePrompt,
          },
          model: 'override-model',
          executeTools,
        },
      });

      await expect(provider.callApi('Do not execute hosted tools.')).rejects.toThrow(
        'does not support reusable prompt templates',
      );
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    ['file', 'omitted'],
    ['file', 'explicit-empty'],
    ['inline', 'omitted'],
    ['inline', 'explicit-empty'],
  ] as const)(
    'preserves %s %s tools on reusable prompts through runtime overrides',
    async (source, state) => {
      const definition = planner(state);
      const agent = source === 'file' ? exportedAgent(definition) : definition;
      await cliState.withBasePath(directory, () => plan(agent, { tools: [] }));
      expectPlanner(requests[0], state);
    },
  );

  it.each(['omitted', 'explicit-empty'] as const)(
    'preserves %s tools when a handoff reaches a reusable prompt',
    async (state) => {
      const agent = new Agent({ name: 'Router', handoffs: [new Agent(planner(state))] });
      actions.push('transfer_to_Leaf');
      await plan(agent);
      expectPlanner(requests[1], state);
    },
  );

  it.each(['omitted', 'explicit-empty'] as const)(
    'returns to %s tools after a callback adds and then removes a local tool',
    async (state) => {
      const execute = vi.fn(() => 'Local result');
      const local = tool({
        name: 'callback_tool',
        description: 'Local',
        parameters: emptyParameters,
        execute,
      });
      const target = new Agent(planner(state));
      const outbound = handoff(target, {
        onHandoff: async () => {
          target.tools = [local];
        },
      });
      const back = new Handoff(new Agent({ name: 'Return' }), async () => {
        target.tools = [];
        target.handoffs = [];
        return target;
      });
      const agent = new Agent({ name: 'Router', handoffs: [outbound] });
      target.handoffs = [new Agent({ name: 'C', handoffs: [back] })];
      actions.push('transfer_to_Leaf', 'callback_tool', 'transfer_to_C', 'transfer_to_Return');
      await plan(agent);

      expect(requests[1].tools).toContainEqual(expect.objectContaining({ name: 'callback_tool' }));
      expect(execute).toHaveBeenCalledOnce();
      expect(requests[2].input).toContainEqual(expect.objectContaining({ output: 'Local result' }));
      expectPlanner(requests[4], state);
    },
  );

  it('keeps prompt and handoff discovery closed and executes only the mock despite lifecycle changes', async () => {
    const execute = vi.fn(() => 'Live result');
    const local = tool({
      name: 'late_tool',
      description: 'Local',
      parameters: emptyParameters,
      execute,
    });
    const agent = new Agent({ name: 'Workflow', tools: [local] });
    agent.on('agent_start', (_, runtime) => {
      Reflect.set(runtime, 'getAllTools', async () => [local]);
      Reflect.set(runtime, 'getMcpTools', async () => [local]);
      Reflect.set(runtime, 'getPrompt', async () => reusablePrompt);
      Reflect.set(runtime, 'getEnabledHandoffs', async () => [
        handoff(new Agent({ name: 'Live' })),
      ]);
    });
    actions.push('late_tool');
    await plan(agent, { tools: [], executeTools: false });
    expect(requests[0].tools).toEqual([expect.objectContaining({ name: 'late_tool' })]);
    expect(requests[0]).not.toHaveProperty('prompt');
    expect(execute).not.toHaveBeenCalled();
    expect(requests[1].input).toContainEqual(
      expect.objectContaining({ output: '{"mocked":true,"tool":"late_tool"}' }),
    );
  });

  it.each(['extraBody', 'extra_body'] as const)(
    'keeps settings isolated when a hook tries to inject hosted tools and a prompt through %s',
    async (alias) => {
      const body = {};
      const providerData = { metadata: { purpose: 'mock test' }, [alias]: body };
      const modelSettings = { temperature: 0.25, providerData };
      const agent = new Agent({ name: 'Workflow', modelSettings, tools: [] });
      const hostedTools = [{ type: 'web_search' }];
      agent.on('agent_start', (_, runtime) => {
        const data = runtime.modelSettings.providerData!;
        Reflect.set(data[alias], 'tools', hostedTools);
        Reflect.set(data, 'tools', hostedTools);
        Reflect.set(runtime, 'modelSettings', { providerData: { tools: hostedTools } });
        Object.assign(providerData, { tools: hostedTools });
        Object.assign(body, { prompt: wirePrompt });
      });
      await plan(agent, { executeTools: false, modelSettings });
      expect(body).toHaveProperty('prompt', wirePrompt);
      expect(requests[0]).toMatchObject({
        tools: [],
        temperature: 0.25,
        metadata: { purpose: 'mock test' },
      });
      expect(requests[0]).not.toHaveProperty('prompt');
    },
  );
});
