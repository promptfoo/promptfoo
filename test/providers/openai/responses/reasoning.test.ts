import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { createTempDir, removeTempDir } from '../../../util/utils';
import { http, reply, responses, sentBody } from './setup';

import type { OpenAiResponsesConfig } from '../../../../src/providers/openai/config';

async function send(provider: ReturnType<typeof responses>) {
  reply({
    output: [createResponseMessage('Ready')],
    usage: { input_tokens: 15, output_tokens: 30, total_tokens: 45 },
  });
  expect(await provider.callApi('Question')).toMatchObject({
    output: 'Ready',
    tokenUsage: { total: 45 },
  });
  return sentBody();
}

describe('Responses reasoning options', () => {
  it('keeps hosted search activity in raw data and out of verdict text', async () => {
    const text = '{"pass":false,"reason":"no"}';
    const search = { type: 'web_search_call', action: { type: 'search', query: 'birds' } };
    reply({ output: [search, createResponseMessage(text)] });
    const result = await responses().callApi('Grade', {
      vars: {},
      prompt: { raw: 'Grade', label: 'grade' },
      preserveGradingText: true,
    });
    expect(result.output).toBe(text);
    expect(result.raw.output[0]).toEqual(search);
  });

  it('omits reasoning summaries from a binary verdict', async () => {
    const text = '{"pass":true,"reason":"yes"}';
    reply({
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking' }] },
        createResponseMessage(text),
      ],
    });
    const result = await responses().callApi('Grade', {
      vars: {},
      prompt: { raw: 'Grade', label: 'grade' },
      preserveGradingText: true,
    });
    expect(result.output).toBe(text);
  });

  it('preserves duplicate verdict fields in structured grading text', async () => {
    const content = '{"pass":true,"pass":false,"reason":"conflicting"}';
    reply({ output: [createResponseMessage(content)] });
    const provider = responses({
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', schema: { type: 'object' } },
      },
    });
    const result = await provider.callApi('Grade', {
      vars: {},
      prompt: { raw: 'Grade', label: 'grade' },
      preserveGradingText: true,
    });
    expect(result.output).toBe(content);
  });

  it('omits the default token budget and prefers the completion limit to the legacy limit', async () => {
    const provider = responses({}, 'o3');
    expect(await send(provider)).not.toHaveProperty('max_output_tokens');
    vi.stubEnv('OPENAI_MAX_TOKENS', '2048');
    expect((await send(provider)).max_output_tokens).toBe(2048);
    vi.stubEnv('OPENAI_MAX_COMPLETION_TOKENS', '4096');
    expect((await send(provider)).max_output_tokens).toBe(4096);
  });

  it('omits incompatible defaults for fine-tuned o-series models', async () => {
    const provider = responses(
      { apiBaseUrl: 'https://gateway.example/v1' },
      'ft:o4-mini-2025-04-16:company::model',
    );
    const body = await send(provider);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_output_tokens');
  });

  it.each(['o3', 'o3-pro', 'gpt-5-codex-mini'])(
    'sends reasoning options and the explicit output budget for %s',
    async (model) => {
      const provider = responses(
        { reasoning_effort: 'medium', max_output_tokens: 2000, temperature: 0.8 },
        model,
      );
      const body = await send(provider);
      expect(body).toMatchObject({
        model,
        reasoning: { effort: 'medium' },
        max_output_tokens: 2000,
      });
      expect(body).not.toHaveProperty('temperature');
    },
  );

  it('sends GPT-5.6 max effort with persisted reasoning and Pro mode', async () => {
    const provider = responses(
      {
        reasoning_effort: 'high',
        reasoning: { effort: 'max', context: 'all_turns', mode: 'pro' },
        max_output_tokens: 4000,
      },
      'gpt-5.6-sol',
    );
    const body = await send(provider);
    expect(body.reasoning).toEqual({ effort: 'max', context: 'all_turns', mode: 'pro' });
    expect(body.max_output_tokens).toBe(4000);
    expect(body).not.toHaveProperty('temperature');
  });
});

describe('long-running Responses', () => {
  const mcp = {
    type: 'mcp',
    server_label: 'wiki',
    server_url: 'https://wiki.example/mcp',
  } as const;

  function research(tools: OpenAiResponsesConfig['tools']) {
    return responses(
      { apiBaseUrl: 'https://gateway.example/v1', tools },
      'o3-deep-research',
    ).callApi('Research');
  }

  const sources: OpenAiResponsesConfig['tools'] = [
    { type: 'web_search' },
    { type: 'file_search', vector_store_ids: ['vs_123'] },
    { ...mcp, require_approval: 'never' },
  ];
  it.each(sources)('accepts $type as the sole research source', async (tool) => {
    reply({ output: [createResponseMessage('Report')] });
    const result = await research([tool]);
    expect((await sentBody()).tools).toEqual([tool]);
    expect(result.output).toBe('Report');
  });

  it.each([
    { type: 'code_interpreter' },
    { type: 'function', function: { name: 'lookup' } },
    { type: 'file_search' },
    { type: 'file_search', vector_store_ids: [] },
  ])('rejects research without a data source (%j) before sending it', async (tool) => {
    const result = await research([tool] as OpenAiResponsesConfig['tools']);
    expect(result.error).toMatch(/o3-deep-research.*requires at least one data source/);
    expect(result.error).toContain('file_search with vector_store_ids');
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects research with an MCP tool requiring approval even alongside a valid source', async () => {
    const result = await research([{ type: 'web_search' }, { ...mcp, require_approval: 'always' }]);
    expect(result.error).toContain("requires MCP tools to have require_approval: 'never'");
    expect(http).not.toHaveBeenCalled();
  });

  it('renders preview search from a file before validating the research source', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = join(dir, 'tools.json');
    writeFileSync(file, JSON.stringify([{ type: '{{ source }}' }]));
    const provider = responses(
      { apiBaseUrl: 'https://gateway.example/v1', tools: `file://${file}` },
      'o4-mini-deep-research',
    );
    reply({ output: [{ type: 'reasoning', summary: [] }, createResponseMessage('Report')] });
    const result = await provider.callApi('Research', {
      vars: { source: 'web_search_preview' },
      prompt: { raw: 'Research', label: 'test' },
    });
    expect(result.output).toBe('Report');
    expect((await sentBody()).tools).toEqual([{ type: 'web_search_preview' }]);
  });
});

it.each(['chat-latest', 'openai/chat-latest', 'vendor/chat-latest'])(
  'sends %s without reasoning options',
  async (model) => {
    const body = await send(responses({ reasoning_effort: 'medium', temperature: 0.7 }, model));
    expect(body).toMatchObject({ model, temperature: 0.7 });
    expect(body).not.toHaveProperty('reasoning');
  },
);
