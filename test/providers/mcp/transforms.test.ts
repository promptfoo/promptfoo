import { describe, expect, it } from 'vitest';
import { createTransformResponse } from '../../../src/providers/mcp/transforms';

describe('MCP createTransformResponse', () => {
  const context = {
    toolName: 'lookup_user',
    toolArgs: { id: '123' },
    originalPayload: { tool: 'lookup_user', args: { id: '123' } },
  };

  it.each([null, false, 0, 'invalid', []].map((structuredContent) => ({ structuredContent })))(
    'keeps the fallback for malformed structured content %j',
    async ({ structuredContent }) => {
      const transform = createTransformResponse(undefined);
      await expect(transform({ content: [], structuredContent }, '[]', context)).resolves.toEqual({
        output: '[]',
      });
    },
  );

  it.each([
    '(\n result,\n content,\n context\n) => `${result.structuredContent.name}:${content}:${context.toolName}`',
    'function extract(result, content, context) { return `${result.structuredContent.name}:${content}:${context.toolName}`; }',
    'async (\n result,\n content,\n context\n) => `${result.structuredContent.name}:${content}:${context.toolName}`',
    'async function extract(result, content, context) { return `${result.structuredContent.name}:${content}:${context.toolName}`; }',
  ])('invokes multiline and named string transforms: %s', async (source) => {
    const transform = createTransformResponse(source);
    await expect(
      transform({ structuredContent: { name: 'Ada' } }, 'fallback text', context),
    ).resolves.toEqual({ output: 'Ada:fallback text:lookup_user' });
  });

  it('does not invoke a multiline object expression containing an arrow callback', async () => {
    const transform = createTransformResponse(`({
      output: result.content.map((part) => part.text).join(' ')
    })`);
    await expect(
      transform({ content: [{ type: 'text', text: 'hello' }] }, 'fallback', context),
    ).resolves.toEqual({ output: 'hello' });
  });
});
