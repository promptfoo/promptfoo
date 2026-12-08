import { expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import * as esm from '../../src/esm';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { createAnthropicEnvOptions } from '../factories/literalFixtures';
import type { SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk';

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

// CLI 2.1.332 emits an empty result for each notification in a batch until
// the last one, which carries the answer for the entire batch.
function placeholder(runId: string) {
  return result('', runId, { num_turns: 0, terminal_reason: undefined });
}

async function run(notifications: unknown[], parent: string | null = null, bashIds: string[] = []) {
  using _sdk = vi.spyOn(esm, 'importModule').mockResolvedValueOnce({
    async *query() {
      for (const id of bashIds) {
        yield* startTask('local_bash', id);
      }
      yield* startTask('local_workflow', 'wf', parent);
      yield result('Main answer');
      yield* notifications;
    },
  });
  const provider = new ClaudeCodeSDKProvider({
    ...createAnthropicEnvOptions(),
    config: { custom_allowed_tools: ['Workflow', 'Bash'] },
  });
  return await withCacheEnabled(false, () => provider.callApi('Verify the sums'));
}

function runWithBashTasks(notifications: unknown[]) {
  return run(notifications, null, ['earlier', 'sh', 'sh2', 'later']);
}

it('returns the answer and cost of a workflow launched on its own', async () => {
  const response = await run([result('Verified', 'wf', { total_cost_usd: 0.03 })]);
  expect(response).toMatchObject({ output: 'Verified', cost: 0.03 });
});

it('keeps the workflow answer and cost when a later batch completes', async () => {
  const response = await runWithBashTasks([
    result('Earlier build', 'earlier'),
    result('Verified', 'wf', { total_cost_usd: 0.03 }),
    placeholder('sh'),
    result('Later build', 'later'),
  ]);
  expect(response.error).toBeUndefined();
  expect(response).toMatchObject({ output: 'Verified', cost: 0.03 });
});

it('takes the batch answer when the workflow finishes last', async () => {
  const response = await runWithBashTasks([
    placeholder('sh'),
    result('Verified', 'wf'),
    result('Later build', 'later'),
  ]);
  expect(response.output).toBe('Verified');
});

it('carries the workflow answer across placeholders in its own session', async () => {
  const response = await runWithBashTasks([
    placeholder('wf'),
    placeholder('sh'),
    result('Sub-agent summary', 'agent', { session_id: 'sub' }),
    result('Verified', 'sh2'),
    result('Later build', 'later'),
  ]);
  expect(response).toMatchObject({ output: 'Verified', sessionId: 'main' });
});

it('keeps the main answer when a sub-agent launched the workflow', async () => {
  const response = await run([result('Sub-agent summary', 'wf')], 'parent-tool');
  expect(response.output).toBe('Main answer');
});

it('surfaces an error from the workflow follow-up', async () => {
  const response = await run([
    {
      ...placeholder('wf'),
      subtype: 'error_max_budget_usd',
      is_error: true,
      errors: [],
    },
  ]);
  expect(response.error).toBe('Claude Agent SDK call failed: error_max_budget_usd');
});

it('returns the structured workflow answer when its text is empty', async () => {
  const response = await run([
    result('', 'wf', { num_turns: 2, structured_output: { verdict: 'Verified' } }),
  ]);
  expect(response.output).toEqual({ verdict: 'Verified' });
});
