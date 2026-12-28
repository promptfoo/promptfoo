import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { runAssertion } from '../../../../src/assertions/index';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { reply, responses, sentBody } from './setup';

const mcp = {
  type: 'mcp' as const,
  server_label: 'wiki',
  server_url: 'https://wiki.example/mcp',
};
const lookup = {
  type: 'mcp_call',
  server_label: 'wiki',
  name: 'lookup',
  arguments: '{"repo":"repo-a"}',
};

describe('Responses MCP tools', () => {
  it.each([
    ['openai-mcp/promptfooconfig.yaml', 'deepwiki'],
    ['openai-mcp/promptfooconfig.authenticated.yaml', 'stripe'],
    ['openai-responses/promptfooconfig.mcp.yaml', 'deepwiki'],
  ])('requires successful MCP evidence in %s', async (example, server_label) => {
    const config = parse(
      readFileSync(new URL(`../../../../examples/${example}`, import.meta.url), 'utf8'),
    );
    const assertion = config.defaultTest.assert[0];
    const provider = responses({ tools: [{ ...mcp, server_label }] });
    const name = config.providers[0].config.tools[0].allowed_tools[0];
    const call = { ...lookup, server_label, name, output: 'Page 42', status: 'completed' };
    const passes = async (...calls: object[]) => {
      reply({ output: [...calls, createResponseMessage('MCP Tool Result (lookup): Page 42')] });
      const providerResponse = await provider.callApi('Question');
      return (await runAssertion({ assertion, provider, providerResponse, test: {} })).pass;
    };
    expect(await passes(call)).toBe(true);
    if (server_label === 'stripe') {
      expect(await passes({ ...call, name: 'create_payment_link' })).toBe(false);
    }
    expect(await passes()).toBe(false);
    expect(await passes(call, { ...call, error: 'Failed' })).toBe(false);
    expect(await passes({ ...call, status: 'in_progress' })).toBe(false);
    expect(await passes({ ...call, server_label: 'other' })).toBe(false);
  });

  it('flattens functions alongside MCP tools and retains per-server access controls', async () => {
    const selective = {
      ...mcp,
      allowed_tools: ['lookup', 'publish'],
      require_approval: { never: { tool_names: ['lookup'] } },
      headers: { Authorization: 'Bearer test-token' },
    };
    const readOnly = {
      ...mcp,
      server_label: 'archive',
      server_url: 'https://archive.example/mcp',
      require_approval: 'never' as const,
      allowed_tools: ['read'],
    };
    const fn = { name: 'get_weather', parameters: { type: 'object' as const, properties: {} } };
    reply({ output: [createResponseMessage('Ready')] });
    await responses({
      tools: structuredClone([{ type: 'function' as const, function: fn }, selective, readOnly]),
    }).callApi('Question');
    expect((await sentBody()).tools).toEqual([{ type: 'function', ...fn }, selective, readOnly]);
  });

  it('shows discovered tools and the arguments requiring approval', async () => {
    reply({
      output: [
        { type: 'mcp_list_tools', server_label: 'wiki', tools: [{ name: 'list_pages' }] },
        { ...lookup, type: 'mcp_approval_request' },
      ],
    });
    const result = await responses({ tools: [mcp] }).callApi('Question');
    expect(result.output).toContain('MCP Tools from wiki');
    expect(result.output).toContain('list_pages');
    expect(result.output).toContain('MCP Approval Required for wiki.lookup: {"repo":"repo-a"}');
  });

  it.each([
    {
      tools: [{ ...mcp, require_approval: 'never' as const }],
      outcome: { output: 'Page 42', error: null },
      rendered: 'MCP Tool Result (lookup): Page 42',
      reason: 'Expected a structured function call',
    },
    {
      tools: undefined,
      outcome: { output: null, error: 'Repository missing' },
      rendered: 'MCP Tool Error (lookup): Repository missing',
      reason: 'MCP tool call failed for lookup: Repository missing',
    },
  ])(
    'does not accept rendered $outcome as a structured function call',
    async ({ tools, outcome, rendered, reason }) => {
      reply({ output: [{ ...lookup, ...outcome }, createResponseMessage('Finished.')] });
      const provider = responses({ tools });
      const providerResponse = await provider.callApi('Question');
      expect(providerResponse.output).toBe(rendered + '\nFinished.');
      const result = await runAssertion({
        provider,
        providerResponse,
        test: {},
        assertion: { type: 'is-valid-openai-tools-call' },
      });
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining(reason),
      });
      if (!outcome.error) {
        expect(result.reason).not.toContain('lookup');
      }
    },
  );
});
