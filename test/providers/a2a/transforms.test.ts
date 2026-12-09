import { describe, expect, it } from 'vitest';
import { createTransformResponse } from '../../../src/providers/a2a/transforms';
import { createTextParts } from '../../factories/literalFixtures';

describe('A2A createTransformResponse', () => {
  const finalResponse = {
    events: [{ statusUpdate: { status: { state: 'TASK_STATE_COMPLETED' } } }],
    message: createTextParts('hello from message', 'ROLE_AGENT'),
    raw: {
      message: createTextParts('hello from message', 'ROLE_AGENT'),
    },
    task: {
      id: 'task-1',
      status: { state: 'TASK_STATE_COMPLETED' },
    },
  };

  const context = {
    events: finalResponse.events,
    message: finalResponse.message,
    mode: 'stream' as const,
    raw: finalResponse.raw,
    task: finalResponse.task,
  };

  it.each([
    '(\n json,\n text,\n context\n) => `${json.task.id}:${text}:${context.mode}`',
    'function extract(json, text, context) { return `${json.task.id}:${text}:${context.mode}`; }',
    'async (\n json,\n text,\n context\n) => `${json.task.id}:${text}:${context.mode}`',
    'async function extract(json, text, context) { return `${json.task.id}:${text}:${context.mode}`; }',
  ])('invokes multiline and named string transforms: %s', async (source) => {
    const transform = createTransformResponse(source);
    await expect(transform(finalResponse, 'fallback text', context)).resolves.toEqual({
      output: 'task-1:fallback text:stream',
    });
  });

  it('does not invoke a multiline object expression containing an arrow callback', async () => {
    const transform = createTransformResponse(`({
      output: json.message.parts.map((part) => part.text).join(' ')
    })`);
    await expect(transform(finalResponse, 'fallback', context)).resolves.toEqual({
      output: 'hello from message',
    });
  });
});
