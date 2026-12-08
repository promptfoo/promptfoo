import { Agent, run, tool } from '@openai/agents';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDeferred } from '../../util/utils';
import {
  emptyParameters,
  finalOutput,
  functionOutput,
  installResponsesApi,
  restoreModelProvider,
} from './agentsTestUtils';

const outer = { model: 'gpt-5.6-terra', modelSettings: { temperature: 0.2 } };
const inner = { model: 'gpt-5.4-mini', modelSettings: { temperature: 0.9 } };

beforeEach(() => {
  vi.resetModules();
});
afterEach(restoreModelProvider);

it.each(['before import', 'between imports'])(
  'isolates nested runs for an agent tool created %s',
  async (timing) => {
    if (timing === 'between imports') {
      await import('../../../src/providers/openai/agents');
    }
    const privateTool = tool({
      name: 'child_only',
      description: 'For child',
      parameters: emptyParameters,
      execute: () => 'child',
    });
    const child = new Agent({ name: 'Child', ...inner, tools: [privateTool] });
    const delegate = child.asTool({ toolName: 'delegate', toolDescription: 'Delegate a task' });
    vi.resetModules();
    const { OpenAiAgentsProvider } = await import('../../../src/providers/openai/agents');
    const root = new Agent({ name: 'Root', tools: [delegate] });
    const requests = installResponsesApi(() =>
      requests.length === 1 ? functionOutput('delegate', '{"input":"Child task"}') : finalOutput(),
    );
    expect(
      (
        await new OpenAiAgentsProvider('agent', { config: { agent: root, ...outer } }).callApi(
          'Delegate',
        )
      ).output,
    ).toBe('Done.');
    expect(requests).toMatchObject([
      { model: outer.model, temperature: 0.2, tools: [{ name: 'delegate' }] },
      { model: inner.model, temperature: 0.9, tools: [{ name: 'child_only' }] },
      { model: outer.model, temperature: 0.2, tools: [{ name: 'delegate' }] },
    ]);
    expect(child).toMatchObject(inner);
  },
);

it('keeps overrides out of detached runs started by a tool', async () => {
  const background = new Agent({ name: 'Worker', ...inner });
  const gate = createDeferred<void>();
  let detached: Promise<unknown> | undefined;
  const schedule = tool({
    name: 'schedule',
    description: 'Schedule work',
    parameters: emptyParameters,
    execute: () => {
      detached = gate.promise.then(() => run(background, 'Later'));
      return 'queued';
    },
  });
  const requests = installResponsesApi(() =>
    requests.length === 1 ? functionOutput('schedule') : finalOutput(),
  );
  const { OpenAiAgentsProvider } = await import('../../../src/providers/openai/agents');
  const root = new Agent({ name: 'Root', tools: [schedule] });
  await new OpenAiAgentsProvider('agent', { config: { agent: root, ...outer } }).callApi(
    'Schedule',
  );
  gate.resolve();
  await detached;
  expect(requests).toMatchObject([
    { model: outer.model, temperature: 0.2 },
    { model: outer.model, temperature: 0.2 },
    { model: inner.model, temperature: 0.9 },
  ]);
});
