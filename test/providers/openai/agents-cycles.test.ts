import { Agent, Handoff, handoff, tool } from '@openai/agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiAgentsProvider } from '../../../src/providers/openai/agents';
import { createDeferred } from '../../util/utils';
import {
  emptyParameters,
  finalOutput,
  functionOutput,
  installResponsesApi,
  restoreModelProvider,
  type WireOutput,
  type WireRequest,
} from './agentsTestUtils';

import type { OpenAiAgentsOptions } from '../../../src/providers/openai/agents-types';

const model = 'evaluation';
const forcedLookup = { type: 'function', name: 'lookup' };
const toB = functionOutput('transfer_to_B');
const lookup = functionOutput('lookup');
const toC = functionOutput('transfer_to_C');

// Honor a repeated forced choice, as a model would on the historical second visit to B.
function finish(request: WireRequest) {
  const choice = request.tool_choice as string | { name: string } | undefined;
  const forced = choice === 'required' || (typeof choice === 'object' && choice?.name === 'lookup');
  return forced ? lookup : finalOutput();
}
const roundTrip = [toB, lookup, toC, toB, finish];

let requests: WireRequest[];
let replies: Array<WireOutput[] | ((request: WireRequest) => WireOutput[] | Promise<WireOutput[]>)>;
beforeEach(() => {
  replies = [];
  requests = installResponsesApi((request) => {
    const reply = replies.shift();
    return typeof reply === 'function' ? reply(request) : (reply ?? finalOutput());
  });
});
afterEach(restoreModelProvider);

function lookupAgent(instructions = 'B') {
  const execute = vi.fn(() => instructions + ' result');
  const agent = new Agent({
    name: 'B',
    instructions,
    model: 'b-model',
    modelSettings: { toolChoice: 'lookup' },
    tools: [tool({ name: 'lookup', description: 'Lookup', parameters: emptyParameters, execute })],
  });
  return { agent, execute };
}

function cycle() {
  const { agent: b, execute } = lookupAgent();
  const c = new Agent({ name: 'C', instructions: 'C', model: 'c-model', handoffs: [b] });
  b.handoffs = [c];
  const root = new Agent({
    name: 'Router',
    instructions: 'Router',
    model: 'router-model',
    handoffs: [b],
  });
  return { root, b, c, execute };
}

function provider(agent: OpenAiAgentsOptions['agent'], options: OpenAiAgentsOptions = { model }) {
  return new OpenAiAgentsProvider('workflow', { config: { agent, ...options } });
}

const choices = (calls = requests) => calls.map((r) => r.tool_choice);
const sourceModels = ['router-model', 'b-model', 'b-model', 'c-model', 'b-model'];
const satisfiedLookup = [undefined, forcedLookup, undefined, undefined, undefined];

describe('tool choice across handoffs', () => {
  it('does not execute the forced lookup again on a plain return to B', async () => {
    const { root, execute } = cycle();
    replies.push(...roundTrip);
    expect((await provider(root).callApi('Lookup')).output).toBe('Done.');
    expect(execute).toHaveBeenCalledOnce();
    expect(choices()).toEqual(satisfiedLookup);
    expect(requests.map((r) => r.model)).toEqual(Array(5).fill(model));
  });

  it('keeps each source model when the inline router has no overrides', async () => {
    const { b } = cycle();
    const router = { name: 'Router', instructions: 'Router', model: 'router-model', handoffs: [b] };
    replies.push(...roundTrip);
    await provider(router, {}).callApi('Lookup');
    expect(requests.map((r) => r.model)).toEqual(sourceModels);
    expect(choices()).toEqual(satisfiedLookup);
  });

  it('requires a tool on the first turn of each agent with a settings-only override', async () => {
    const { root } = cycle();
    replies.push(...roundTrip);
    await provider(root, { modelSettings: { toolChoice: 'required' } }).callApi('Lookup');
    expect(choices()).toEqual(['required', 'required', undefined, 'required', undefined]);
    expect(requests.map((r) => r.model)).toEqual(sourceModels);
  });

  it('uses empty provider settings to clear a forced choice on a reached agent', async () => {
    const { root, b } = cycle();
    replies.push(toB);
    await provider(root, { modelSettings: {} }).callApi('Lookup');
    expect(requests[1]).not.toHaveProperty('tool_choice');
    expect(b.modelSettings.toolChoice).toBe('lookup');
  });

  it('honors an explicit none set by the return callback after B has used a tool', async () => {
    const { root, b, c, execute } = cycle();
    c.handoffs = [
      handoff(b, {
        onHandoff: async () => {
          b.modelSettings = { toolChoice: 'none' };
        },
      }),
    ];
    replies.push(toB, lookup, toC, toB);
    await provider(root).callApi('Lookup');
    expect(choices()).toEqual([undefined, forcedLookup, undefined, undefined, 'none']);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps forcing lookup when reset is disabled and honors cancellation during the next request', async () => {
    const controller = new AbortController();
    const { agent, execute } = lookupAgent();
    const target = {
      name: 'B',
      instructions: 'B',
      tools: agent.tools,
      modelSettings: { toolChoice: 'lookup' },
      resetToolChoice: false,
    };
    const instance = provider({
      name: 'Router',
      instructions: 'Route',
      handoffs: [{ agent: target }],
    });
    replies.push(toB, lookup, () => {
      controller.abort();
      return finalOutput();
    });
    await expect(
      instance.callApi('Lookup', undefined, { abortSignal: controller.signal }),
    ).rejects.toThrow(/abort/i);
    expect(choices()).toEqual([undefined, forcedLookup, forcedLookup]);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('forces the independent lookup on a different agent also named B', async () => {
    const { root, b, c, execute } = cycle();
    const second = lookupAgent('B2');
    second.agent.model = 'b2-model';
    c.handoffs = [new Handoff(b, async () => second.agent)];
    replies.push(toB, lookup, toC, toB, finish);
    await provider(root).callApi('Lookup');
    expect(execute).toHaveBeenCalledOnce();
    expect(second.execute).toHaveBeenCalledOnce();
    expect(requests[4]).toMatchObject({
      instructions: 'B2',
      tool_choice: forcedLookup,
      model,
    });
    expect(requests[5]).not.toHaveProperty('tool_choice');
    expect(requests[5].input).toContainEqual(expect.objectContaining({ output: 'B2 result' }));
  });

  it('refreshes a dynamic return to B while remembering its satisfied lookup', async () => {
    const { root, b, c, execute } = cycle();
    const leaf = new Agent({ name: 'Leaf', model: 'leaf-model', instructions: 'Old' });
    const schema = {
      type: 'object' as const,
      properties: { route: { type: 'string' as const } },
      required: ['route'],
      additionalProperties: false,
    };
    const declared = new Agent({ name: 'Declared' });
    const back = new Handoff(declared, async (context, args) => {
      const { route } = JSON.parse(args);
      b.instructions = (context.context as { account: string }).account + ' ' + route;
      b.model = 'callback-model';
      b.modelSettings = { toolChoice: 'lookup', temperature: 0.25, topP: 0.4 };
      b.tools = [
        ...b.tools,
        tool({
          name: 'marker',
          description: 'Route',
          parameters: emptyParameters,
          execute: () => route,
        }),
      ];
      leaf.instructions = 'Resolve ' + route;
      b.handoffs = [leaf];
      return b;
    });
    c.handoffs = [
      back.clone({
        toolName: 'return_to_b',
        toolDescription: 'Return to B',
        inputJsonSchema: schema,
        strictJsonSchema: false,
        inputFilter: (data) => ({ ...data, inputHistory: 'Public handoff', preHandoffItems: [] }),
      }),
      handoff(leaf, { isEnabled: async () => false }),
    ];
    replies.push(
      toB,
      lookup,
      toC,
      functionOutput('return_to_b', '{"route":"back"}'),
      functionOutput('marker'),
      functionOutput('transfer_to_Leaf'),
    );
    const context = {
      prompt: { raw: 'Private input', label: 'route' },
      vars: { account: 'billing' },
    };
    expect((await provider(root).callApi('Private input', context)).output).toBe('Done.');
    expect(requests[3].tools).toEqual([
      expect.objectContaining({
        name: 'return_to_b',
        description: 'Return to B',
        parameters: schema,
        strict: false,
      }),
    ]);
    expect(JSON.stringify(requests[3].input)).toContain('Private input');
    expect(JSON.stringify(requests[4].input)).not.toContain('Private input');
    expect(JSON.stringify(requests[4].input)).toContain('Public handoff');
    expect(requests[4]).toMatchObject({
      instructions: 'billing back',
      model,
      temperature: 0.25,
      top_p: 0.4,
    });
    expect(requests[4].tools).not.toContainEqual(
      expect.objectContaining({ name: 'transfer_to_C' }),
    );
    expect(requests[4]).not.toHaveProperty('tool_choice');
    expect(execute).toHaveBeenCalledOnce();
    expect(requests[5].input).toContainEqual(expect.objectContaining({ output: 'back' }));
    expect(requests[6]).toMatchObject({ instructions: 'Resolve back', model });
    expect(b.model).toBe('callback-model');
    expect(leaf.model).toBe('leaf-model');
  });
});

describe('reusing an agent graph', () => {
  it('preserves listeners and resets the lookup on convenience handoffs on both runs', async () => {
    const { root, b, c, execute } = cycle();
    const onHandoff = vi.fn();
    root.handoffs = [handoff(b, { onHandoff })];
    b.handoffs = [handoff(c, { onHandoff })];
    c.handoffs = [handoff(b, { onHandoff })];
    const starts = vi.fn();
    const once = vi.fn();
    b.once('agent_start', once);
    b.on('agent_tool_start', starts);
    const instance = provider(root);
    replies.push(...roundTrip);
    await instance.callApi('First');
    b.off('agent_tool_start', starts);
    replies.push(...roundTrip);
    await instance.callApi('Second');
    expect(onHandoff).toHaveBeenCalledTimes(6);
    expect(starts).toHaveBeenCalledOnce();
    expect(once).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(choices()).toEqual([...satisfiedLookup, ...satisfiedLookup]);
    expect(b.modelSettings.toolChoice).toBe('lookup');
    expect(b.model).toBe('b-model');
  });

  it('keeps the instructions set on B by each overlapping call after lookup', async () => {
    const { root, b } = cycle();
    const owners = new WeakMap<object, string>();
    b.on('agent_start', ({ context }, runtime) => {
      const owner = owners.get(runtime);
      const id = (context as { id: string }).id;
      runtime.instructions = owner ? 'Return to ' + owner : id;
      owners.set(runtime, id);
    });
    const instance = provider(root);
    const run = (id: string) =>
      instance.callApi(id, { prompt: { raw: id, label: id }, vars: { id } });
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    replies.push(toB, async () => {
      entered.resolve();
      await release.promise;
      return lookup;
    });

    const left = run('left');
    try {
      await Promise.race([entered.promise, left]);
      replies.push(...roundTrip);
      expect((await run('right')).output).toBe('Done.');
    } finally {
      replies.push(toC, toB, finish);
      release.resolve();
      await left;
    }
    for (const id of ['left', 'right']) {
      const own = requests.filter((r) => JSON.stringify(r.input).includes(id));
      expect(own.map((r) => r.instructions)).toEqual(['Router', id, id, 'C', 'Return to ' + id]);
      expect(choices(own)).toEqual(satisfiedLookup);
    }
  });

  it('exposes the configured root addition only at entry on every run', async () => {
    const root = new Agent({ name: 'Router', instructions: 'Original', model: 'router-model' });
    root.handoffs = [new Agent({ name: 'B', handoffs: [root] })];
    root.once('agent_start', (_, runtime) => {
      runtime.instructions = 'First entry';
    });
    const addition = tool({
      name: 'root_added',
      description: 'Only at entry',
      parameters: emptyParameters,
      execute: () => 'Added',
    });
    const instance = provider(root, { model, tools: [addition] });
    const expected = expect.objectContaining({ name: 'root_added' });
    for (const name of ['First entry', 'Original']) {
      replies.push(toB, functionOutput('transfer_to_Router'));
      const from = requests.length;
      await instance.callApi('Return');
      expect(requests[from].instructions).toBe(name);
      expect(requests[from].tools).toContainEqual(expected);
      expect(requests[from + 2].instructions).toBe('Original');
      expect(requests[from + 2].tools).not.toContainEqual(expected);
    }
    expect(root.model).toBe('router-model');
    expect(root.tools).toEqual([]);
  });
});
