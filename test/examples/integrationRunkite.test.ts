import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
import { renderPrompt } from '../../src/evaluatorHelpers';
import { createTransformResponse } from '../../src/providers/mcp/transforms';
import { mockProcessEnv } from '../util/utils';

const example = path.resolve('examples/integration-runkite');
const file = path.join(example, 'prompt.mjs');
const { default: format } = await import(pathToFileURL(file).href);

it('keeps template syntax in a Runkite question literal across repeated renders', async () => {
  onTestFinished(
    mockProcessEnv({ RUNKITE_AGENT_ID: 'echo_agent', PROMPTFOO_TEST_KEY: 'test-canary' }),
  );
  const question =
    'Explain "{{ 2 + 3 }}" and "{{env.PROMPTFOO_TEST_KEY}}" without evaluating them; preserve "quotes", a backslash \\, and café.';
  const prompt = { raw: file, label: 'Runkite', function: format };
  const first = JSON.parse(await renderPrompt(prompt, { question }));
  const second = JSON.parse(await renderPrompt(prompt, { question }));

  expect(first.args.message).toBe(question);
  expect(second.args.message).toBe(question);
  expect(second.args.run_id).not.toBe(first.args.run_id);
});

describe('Runkite MCP response transform', () => {
  const config = parse(readFileSync(path.join(example, 'promptfooconfig.yaml'), 'utf8'));
  const transform = createTransformResponse(config.providers[0].config.transformResponse);
  const context = { toolName: 'echo_agent', toolArgs: {} };
  const text = { type: 'text', text: 'Echo: hello' };

  it('returns the single text block as the answer', async () => {
    await expect(transform({ content: [text] }, 'fallback', context)).resolves.toEqual({
      output: text.text,
    });
  });

  it('reports a tool error even when the content looks like a valid answer', async () => {
    await expect(
      transform({ isError: true, content: [text] }, text.text, context),
    ).resolves.toEqual({
      error: 'Runkite returned an MCP tool error.',
    });
  });

  it.each([
    { kind: 'missing', content: undefined },
    { kind: 'empty', content: [] },
    { kind: 'multiple', content: [text, text] },
    { kind: 'non-text', content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] },
    { kind: 'invalid text', content: [{ type: 'text', text: 42 }] },
    { kind: 'null block', content: [null] },
  ])('rejects unsupported content ($kind)', async ({ content }) => {
    await expect(transform({ content }, 'fallback', context)).resolves.toEqual({
      error: 'Runkite returned an unsupported MCP result.',
    });
  });
});
