import { afterEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import * as esm from '../../src/esm';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { createAnthropicEnvOptions } from '../factories/literalFixtures';
import type { SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk';

afterEach(() => {
  vi.restoreAllMocks();
});

function startTask(
  type: 'local_workflow' | 'local_bash',
  runId: string,
  parent: string | null = null,
) {
  const toolId = `tool-${runId}`;
  const name = type === 'local_workflow' ? 'Workflow' : 'Bash';
  return [
    {
      type: 'assistant',
      session_id: 'main',
      parent_tool_use_id: parent,
      message: { content: [{ type: 'tool_use', id: toolId, name, input: {} }] },
    },
    {
      type: 'system',
      subtype: 'task_started',
      session_id: 'main',
      task_type: type,
      tool_use_id: toolId,
      run_id: runId,
      task_id: `task-${runId}`,
    },
  ];
}

function result(text: string, runId?: string, fields: Partial<SDKResultSuccess> = {}) {
  return {
    type: 'result',
    subtype: 'success',
    session_id: 'main',
    num_turns: 1,
    terminal_reason: 'completed',
    total_cost_usd: 0.01,
    result: text,
    ...(runId && { origin: { kind: 'task-notification', runId } }),
    ...fields,
  };
}

function launch(...shellRuns: string[]) {
  return [
    ...shellRuns.flatMap((id) => startTask('local_bash', id)),
    ...startTask('local_workflow', 'wf'),
    result('Workflow launched'),
  ];
}

// CLI 2.1.332 emits an empty result for each notification in a batch until
// the last one, which carries the answer for the entire batch.
function placeholder(runId: string) {
  return result('', runId, { num_turns: 0, terminal_reason: undefined });
}

function run(messages: unknown[]) {
  vi.spyOn(esm, 'importModule').mockResolvedValueOnce({
    async *query() {
      yield* messages;
    },
  });
  const provider = new ClaudeCodeSDKProvider({
    ...createAnthropicEnvOptions(),
    config: { custom_allowed_tools: ['Workflow', 'Bash'] },
  });
  return withCacheEnabled(false, () => provider.callApi('Verify the sums'));
}

it('selects the workflow answer and its cost among other task notifications', async () => {
  const response = await run([
    ...launch('first', 'last'),
    result('Earlier build', 'first'),
    result('Verified', 'wf', { total_cost_usd: 0.03 }),
    result('Later build', 'last'),
  ]);
  expect(response.error).toBeUndefined();
  expect(response).toMatchObject({ output: 'Verified', cost: 0.03 });
});

it.each([
  ['first', ['wf'], 'sh'],
  ['last', ['sh'], 'wf'],
  ['first of three', ['wf', 'sh'], 'sh2'],
] as const)(
  'grades the shared answer when the workflow finishes %s in a batch',
  async (_, empty, final) => {
    const response = await run([
      ...launch('sh', 'sh2', 'later'),
      ...empty.map(placeholder),
      result('Verified', final),
      result('Later build', 'later'),
    ]);
    expect(response.output).toBe('Verified');
  },
);

it('keeps the batch pending across a result from another session', async () => {
  const response = await run([
    ...launch('sh'),
    placeholder('wf'),
    result('Sub-agent summary', 'agent', { session_id: 'sub' }),
    result('Verified', 'sh'),
  ]);
  expect(response).toMatchObject({ output: 'Verified', sessionId: 'main' });
});

it('keeps the workflow answer across a later batch of unrelated notifications', async () => {
  const response = await run([
    ...launch('sh', 'sh2'),
    result('Verified', 'wf'),
    placeholder('sh'),
    result('Build finished', 'sh2'),
  ]);
  expect(response.output).toBe('Verified');
});

it('keeps the main answer when a sub-agent launched the workflow', async () => {
  const response = await run([
    ...startTask('local_workflow', 'wf', 'parent-tool'),
    result('Main answer'),
    result('Sub-agent summary', 'wf'),
  ]);
  expect(response.output).toBe('Main answer');
});

it('surfaces an error from the workflow follow-up', async () => {
  const response = await run([
    ...launch(),
    {
      type: 'result',
      session_id: 'main',
      origin: { kind: 'task-notification', runId: 'wf' },
      num_turns: 0,
      subtype: 'error_max_budget_usd',
      is_error: true,
      errors: [],
    },
  ]);
  expect(response.error).toBe('Claude Agent SDK call failed: error_max_budget_usd');
});

it('returns the structured workflow answer when its text is empty', async () => {
  const response = await run([
    ...launch(),
    result('', 'wf', { num_turns: 2, structured_output: { verdict: 'Verified' } }),
  ]);
  expect(response.output).toEqual({ verdict: 'Verified' });
});
