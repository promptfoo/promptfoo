import { describe, expect, it } from 'vitest';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { reply, responses, sentBody } from './setup';

import type { OpenAiWebSearchTool } from '../../../../src/providers/openai/types';

describe('Responses tool calls', () => {
  it.each([
    {
      type: 'web_search',
      search_context_size: 'low',
      filters: { allowed_domains: ['developers.openai.com'] },
      user_location: {
        type: 'approximate',
        country: 'US',
        city: 'San Francisco',
        region: 'California',
        timezone: 'America/Los_Angeles',
      },
      external_web_access: false,
      return_token_budget: 'unlimited',
    },
    {
      type: 'web_search_preview',
      search_context_size: 'high',
      user_location: { type: 'approximate', country: 'US' },
    },
    {
      type: 'web_search',
      search_context_size: 'medium',
      filters: null,
      user_location: null,
      external_web_access: true,
      return_token_budget: 'default',
    },
  ] satisfies OpenAiWebSearchTool[])(
    'sends $type options with $search_context_size context',
    async (tool) => {
      reply({ output: [createResponseMessage('Found documentation')] });
      const result = await responses({ tools: [structuredClone(tool)] }, 'gpt-5.6-sol').callApi(
        'Search',
      );
      expect((await sentBody()).tools).toEqual([tool]);
      expect(result.output).toBe('Found documentation');
    },
  );

  it.each([false, true])(
    'sends parallel_tool_calls=%s alongside the function',
    async (parallel) => {
      const tool = { type: 'function' as const, name: 'weather' };
      const content = [{ type: 'tool_call', name: 'weather', input: { city: 'Paris' } }];
      const output = [{ type: 'message', role: 'assistant', content }];
      reply({ output });
      const result = await responses({ tools: [tool], parallel_tool_calls: parallel }).callApi(
        'Weather?',
      );
      expect(await sentBody()).toMatchObject({ tools: [tool], parallel_tool_calls: parallel });
      expect(result.raw.output).toEqual(output);
    },
  );

  it('returns unhandled calls and tool results as JSON lines', async () => {
    const call = { type: 'function_call', name: 'weather', id: 'a', input: { city: 'Paris' } };
    const nested = { type: 'tool_use', name: 'clock', id: 'b', input: { zone: 'UTC' } };
    const answer = { type: 'tool_result', tool_call_id: 'a', output: { conditions: 'Sunny' } };
    const output = [call, { type: 'message', role: 'assistant', content: [nested] }, answer];
    reply({ output });
    const result = await responses().callApi('Weather?');
    expect(result.output.split('\n').map((line: string) => JSON.parse(line))).toEqual([
      call,
      nested,
      answer,
    ]);
    expect(result.raw.output).toEqual(output);
  });
});

describe('Responses tool billing', () => {
  const usage = { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 };
  const search = {
    type: 'web_search_call',
    action: { type: 'search', query: 'pricing' },
    status: 'completed',
  };

  it('renders search and navigation in order and charges web and file search fees', async () => {
    reply({
      model: 'gpt-5.4-mini',
      output: [
        search,
        { ...search, action: { type: 'search', query: 'tax' } },
        { ...search, action: { type: 'find_in_page', query: 'rates' } },
        { ...search, action: { type: 'open_page', url: 'https://example.org' } },
        { type: 'file_search_call', status: 'completed' },
      ],
      usage,
    });
    const provider = responses({ tools: [{ type: 'web_search_preview' }] }, 'gpt-5.4-mini');
    const result = await provider.callApi('Search');
    expect(result.output).toBe(
      'Web Search: "pricing"\nWeb Search: "tax"\nFinding in page: "rates"\nOpening page: https://example.org',
    );
    expect(result.cost).toBeCloseTo(0.0237, 10);
  });

  it.each([
    ['gpt-4o', 0.025],
    ['ft:o4-mini-2025-04-16:company::model', 0.01, 'https://gateway.example/v1'],
    ['gpt-6-luna', 0.01],
    ['gpt-daybreak-blue-latest', 0.01],
    ['gpt-daybreak-red-latest', 0.01],
  ] as const)('bills a preview search on %s', async (model, fee, apiBaseUrl?: string) => {
    reply({
      output: [search],
      usage: { input_tokens: 0, output_tokens: 0, cache_write_input_tokens: 0 },
    });
    const provider = responses({ apiBaseUrl, tools: [{ type: 'web_search_preview' }] }, model);
    expect((await provider.callApi('Search')).cost).toBe(fee);
  });

  it.each(['web_search', 'web_search_2025_08_26'] as const)(
    'charges the effective search tool fee when %s replaces preview',
    async (type) => {
      reply({
        model: 'gpt-4o',
        output: [search],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      });
      const provider = responses({
        tools: [{ type: 'web_search_preview' }],
        passthrough: { tools: [{ type }] },
      });
      expect((await provider.callApi('Search')).cost).toBeCloseTo(0.01, 10);
    },
  );

  it('bills the served priority tier after requesting flex', async () => {
    reply({
      model: 'gpt-5.4-mini',
      service_tier: 'priority',
      output: [createResponseMessage('Done')],
      usage,
    });
    const provider = responses({ service_tier: 'flex' }, 'gpt-5.4-mini');
    expect((await provider.callApi('Question')).cost).toBeCloseTo(0.0024, 10);
  });

  it('charges tokens alone when only the code interpreter container ID is known', async () => {
    reply({
      model: 'gpt-5.4-mini',
      output: [
        {
          type: 'code_interpreter_call',
          code: 'print(1)',
          container_id: 'cntr_a',
          status: 'completed',
        },
      ],
      usage,
    });
    const tool = {
      type: 'code_interpreter' as const,
      container: { type: 'auto', memory_limit: '4g' },
    };
    const provider = responses({ tools: [tool] }, 'gpt-5.4-mini');
    const result = await provider.callApi('Use Python');
    expect(result.output).toBe('Code Interpreter: print(1)');
    expect(result.cost).toBeCloseTo(0.0012, 10);
  });
});
