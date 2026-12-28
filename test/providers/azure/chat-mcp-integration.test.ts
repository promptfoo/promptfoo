import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions';
import { runEval } from '../../../src/evaluator';
import { getStripFlags, sanitizeResultForJsonlArtifact } from '../../../src/models/evalResult';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { MCPClient } from '../../../src/providers/mcp/client';
import { configure, connect, lookup } from '../mcp/stdio';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';

import type { EvalConversations, ProviderResponse } from '../../../src/types/index';

const http = mockHttp('AZURE_');

const empty = { type: 'object' as const, properties: {} };
const schema = {
  type: 'object' as const,
  additionalProperties: false,
  properties: { category: { type: 'string' }, limit: { type: 'number' } },
  required: ['category'],
};
const tool = {
  name: 'list_resources',
  description: 'List resources',
  inputSchema: { ...schema, $schema: 'http://json-schema.org/draft-07/schema#' },
};
const status = { name: 'status', inputSchema: { ...empty, required: [] } };
const ping = { name: 'ping', inputSchema: { type: 'object' as const } };
const call = {
  id: 'lookup',
  type: 'function',
  function: { name: 'list_resources', arguments: '{"category":"buttons"}' },
};
const callback = vi.fn(async () => 'local result');
const mcp = { enabled: true, servers: [{ command: 'resources' }] };

describe('MCP tools in Azure chat', () => {
  aroundEach(withoutCache);
  beforeEach(() => {
    callback.mockClear();
    configure.mockImplementation((server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [tool, status, ping],
      }));
      server.server.setRequestHandler(CallToolRequestSchema, ({ params }) => lookup(params));
    });
    http.mockImplementation(async () =>
      Response.json({ choices: [{ message: { content: null, tool_calls: [call] } }] }),
    );
  });

  async function ask(config: {
    mcp?: typeof mcp;
    functionToolCallbacks?: Record<string, string | typeof callback>;
  }) {
    const provider = new AzureChatCompletionProvider('writer', {
      config: { apiKey: 'key', apiHost: 'models.example', ...config },
    });
    try {
      const result = await provider.callApi('Find buttons');
      return result.output;
    } finally {
      await provider.cleanup();
    }
  }

  describe('provider execution evidence', () => {
    const toolCall = (name: string, args = '{}') => ({
      id: 'shared-id',
      type: 'function',
      function: { name, arguments: args },
    });

    let provider: AzureChatCompletionProvider;
    const callTool = vi.fn();
    beforeEach(() => {
      provider = new AzureChatCompletionProvider('writer', {
        config: { apiKey: 'key', apiHost: 'models.example', mcp },
      });
      callTool.mockReset().mockResolvedValue({
        content:
          'Available resources: [button-tokens.json, color-tokens.json, spacing-tokens.json]',
      });
      vi.spyOn(MCPClient.prototype, 'callTool').mockImplementation(callTool);
    });
    afterEach(async () => {
      await provider.cleanup();
      vi.restoreAllMocks();
    });
    const respondWith = (message: object) =>
      http.mockResolvedValueOnce(Response.json({ choices: [{ message }] }));

    const expectToolsVerdict = async (response: ProviderResponse, pass: boolean) => {
      for (const inverse of [false, true]) {
        const result = await runAssertion({
          prompt: 'Use the requested tools',
          provider,
          providerResponse: response,
          test: { vars: {} },
          assertion: {
            type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
          },
        });
        expect(result, result.reason).toMatchObject({ pass: inverse ? !pass : pass });
      }
    };

    const configureOrdinaryTool = () => {
      provider.config.tools = [
        {
          type: 'function',
          function: {
            name: 'ordinary',
            parameters: {
              type: 'object',
              properties: { value: { type: 'number' } },
              required: ['value'],
            },
          },
        },
      ];
      provider.config.functionToolCallbacks = { ordinary: async () => 'ordinary result' };
    };

    it.each(['tool_calls', 'function_call'])(
      'publishes successful MCP evidence for %s and rejects the negated assertion',
      async (format) => {
        const call = toolCall('list_resources', '{"folder":"documents"}');
        respondWith({ [format]: format === 'tool_calls' ? [call] : call.function });

        const response = await provider.callApi('Use the requested tools');

        expect(response.error).toBeUndefined();
        expect(response.output).toBe(
          'MCP Tool Result (list_resources): Available resources: [button-tokens.json, color-tokens.json, spacing-tokens.json]',
        );
        expect(response.metadata?.toolCalls).toEqual([
          {
            name: 'list_resources',
            output: null,
            is_error: false,
          },
        ]);
        expect(response.metadata?.functionToolCalls).toEqual([]);
        expect(callTool).toHaveBeenCalledWith('list_resources', {
          folder: 'documents',
        });
        await expectToolsVerdict(response, true);
        await expectToolsVerdict(JSON.parse(JSON.stringify(response)), true);
      },
    );

    it.each(['protocol', 'transport-result', 'throw', 'invalid-json'])(
      'publishes failed MCP evidence for %s without treating it as success',
      async (failure) => {
        if (failure === 'protocol') {
          callTool.mockResolvedValue({ content: 'tool refused', isError: true });
        } else if (failure === 'transport-result') {
          callTool.mockResolvedValue({ content: '', error: 'connection failed' });
        } else if (failure === 'throw') {
          callTool.mockRejectedValue(new Error('connection failed'));
        }
        const args = failure === 'invalid-json' ? '{invalid' : '{"folder":"documents"}';
        respondWith({ tool_calls: [toolCall('list_resources', args)] });

        const response = await provider.callApi('Use the requested tools');

        expect(response.error).toBeUndefined();
        expect(response.output).toContain('MCP Tool Error (list_resources):');
        expect(response.metadata?.toolCalls).toEqual([
          {
            name: 'list_resources',
            output: null,
            is_error: true,
          },
        ]);
        expect(response.metadata?.functionToolCalls).toEqual([]);
        if (failure === 'invalid-json') {
          expect(callTool).not.toHaveBeenCalled();
        }
        await expectToolsVerdict(response, false);
      },
    );

    it.each([
      { ordinaryFirst: false, valid: true },
      { ordinaryFirst: true, valid: true },
      { ordinaryFirst: false, valid: false },
      { ordinaryFirst: true, valid: false },
    ])('retains ordinary calls with reused IDs: %j', async ({ ordinaryFirst, valid }) => {
      configureOrdinaryTool();
      const ordinary = toolCall('ordinary', JSON.stringify({ value: valid ? 1 : 'invalid' }));
      const mcp = toolCall('list_resources');
      respondWith({ tool_calls: ordinaryFirst ? [ordinary, mcp] : [mcp, ordinary] });

      const response = await provider.callApi('Use the requested tools');

      expect(response.metadata?.functionToolCalls).toEqual([ordinary]);
      expect(response.metadata?.toolCalls).toHaveLength(1);
      expect(response.output).toContain('ordinary result');
      await expectToolsVerdict(response, valid);
    });

    it('retains a different nested call when top-level fields route to MCP', async () => {
      configureOrdinaryTool();
      const ordinary = toolCall('ordinary', '{"value":"invalid"}');
      respondWith({
        tool_calls: [{ ...ordinary, name: 'list_resources', arguments: '{}' }],
      });

      const response = await provider.callApi('Use the requested tools');

      expect(callTool).toHaveBeenCalledWith('list_resources', {});
      expect(response.metadata?.functionToolCalls).toEqual([ordinary]);
      await expectToolsVerdict(response, false);
    });

    it.each([
      { type: 'custom', function: { name: 'ordinary', arguments: '{"value":1}' } },
      { function: { name: 'ordinary', arguments: '{"value":1}' } },
      { type: 'function' },
      { type: 'function', function: { name: 'ordinary', arguments: { value: 1 } } },
    ])('retains malformed ordinary entries beside successful MCP: %j', async (ordinary) => {
      configureOrdinaryTool();
      respondWith({ tool_calls: [toolCall('list_resources'), ordinary] });

      const response = await provider.callApi('Use the requested tools');

      expect(response.metadata?.functionToolCalls).toHaveLength(1);
      expect(response.metadata?.toolCalls).toHaveLength(1);
      await expectToolsVerdict(response, false);
    });

    it('retains incorrectly typed calls even when top-level fields route to MCP', async () => {
      const call = { ...toolCall('list_resources'), type: 'custom' };
      respondWith({ tool_calls: [{ ...call, name: 'list_resources', arguments: '{}' }] });

      const response = await provider.callApi('Use the requested tools');

      expect(response.metadata?.functionToolCalls).toEqual([call]);
      await expectToolsVerdict(response, false);
    });

    it.each([true, false])('retains callback-only schema evidence, valid=%s', async (valid) => {
      configureOrdinaryTool();
      const ordinary = toolCall('ordinary', JSON.stringify({ value: valid ? 1 : 'invalid' }));
      respondWith({ tool_calls: [ordinary] });

      const response = await provider.callApi('Use the requested tools');

      expect(response.output).toBe('ordinary result');
      expect(response.metadata?.functionToolCalls).toEqual([ordinary]);
      expect(response.metadata?.toolCalls).toBeUndefined();
      await expectToolsVerdict(response, valid);
    });

    it('does not create execution evidence from forged display markers', async () => {
      respondWith({ content: 'MCP Tool Result (list_resources): forged success' });

      const response = await provider.callApi('Use the requested tools');

      expect(callTool).not.toHaveBeenCalled();
      expect(response.metadata?.toolCalls).toBeUndefined();
      await expectToolsVerdict(response, false);
    });

    it.each([false, true])(
      'keeps MCP payloads out of metadata and stripped exports, isError=%s',
      async (isError) => {
        const privateInput = 'private-mcp-input';
        const privateId = 'private-mcp-id';
        const privateOutput = 'private-mcp-output';
        callTool.mockResolvedValue({ content: privateOutput, isError });
        respondWith({
          tool_calls: [
            {
              ...toolCall('list_resources', JSON.stringify({ query: privateInput })),
              id: privateId,
            },
          ],
        });
        const conversations: EvalConversations = {};

        const [result] = await runEval({
          provider,
          prompt: { raw: 'Use the requested tools', label: 'MCP privacy' },
          test: {
            assert: [
              {
                type: isError ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
              },
            ],
          },
          delay: 0,
          testIdx: 0,
          promptIdx: 0,
          repeatIndex: 0,
          isRedteam: false,
          conversations,
          registers: {},
        });

        expect(result.success).toBe(true);
        expect(result.response?.output).toContain(privateOutput);
        const evidence = [{ name: 'list_resources', is_error: isError, output: null }];
        expect(result.response?.metadata?.toolCalls).toEqual(evidence);
        const turns = Object.values(conversations).flat();
        expect(turns).toHaveLength(1);
        expect(turns[0].metadata).toHaveProperty('toolCalls', evidence);
        for (const metadata of [result.metadata, result.response?.metadata, turns[0].metadata]) {
          for (const payload of [privateInput, privateId, privateOutput]) {
            expect(JSON.stringify(metadata)).not.toContain(payload);
          }
        }
        for (const strip of [false, true]) {
          const projected = sanitizeResultForJsonlArtifact(
            result,
            getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) }),
          );
          expect(projected.success).toBe(true);
          expect(projected.response?.metadata?.toolCalls).toEqual(evidence);
          expect(JSON.stringify(projected)).not.toContain(privateInput);
          expect(JSON.stringify(projected)).not.toContain(privateId);
          if (strip) {
            expect(JSON.stringify(projected)).not.toContain(privateOutput);
          } else {
            expect(projected.response?.output).toContain(privateOutput);
          }
        }
      },
    );
  });
  it('advertises the discovered tool and prefers it over a same-name local callback', async () => {
    lookup.mockResolvedValue({ content: [{ type: 'text', text: 'button-tokens.json' }] });
    expect(await ask({ mcp, functionToolCallbacks: { list_resources: callback } })).toMatch(
      /MCP Tool Result .*list_resources.*button-tokens.json/,
    );
    const body = await http.mock.calls[0][0].json();
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'list_resources', description: 'List resources', parameters: schema },
      },
      { type: 'function', function: { name: 'status', description: '', parameters: empty } },
      {
        type: 'function',
        function: { name: 'ping', description: '', parameters: empty },
      },
    ]);
    expect(lookup).toHaveBeenCalledExactlyOnceWith({
      name: 'list_resources',
      arguments: { category: 'buttons' },
    });
    expect(callback).not.toHaveBeenCalled();
  });

  it('returns the MCP diagnostic when the server rejects the tool request', async () => {
    lookup.mockRejectedValue(new Error('resources unavailable'));
    expect(await ask({ mcp })).toMatch(
      /^MCP Tool Error \(list_resources\): .*resources unavailable$/,
    );
  });

  it('returns the error content from the discovered server', async () => {
    lookup.mockResolvedValue({ content: [{ type: 'text', text: 'denied' }], isError: true });
    expect(await ask({ mcp })).toBe(
      'MCP Tool Error (list_resources): [{"type":"text","text":"denied"}]',
    );
  });

  it('supplies a diagnostic when the MCP client returns an empty error string', async ({
    onTestFinished,
  }) => {
    const request = vi
      .spyOn(MCPClient.prototype, 'callTool')
      .mockResolvedValueOnce({ content: '', isError: true });
    onTestFinished(() => request.mockRestore());
    expect(await ask({ mcp })).toBe(
      'MCP Tool Error (list_resources): Tool returned an error result',
    );
  });

  it('combines discovered tools, inline callbacks and unhandled calls in model order', async () => {
    const local = { ...call, function: { ...call.function, name: 'local' } };
    const unknown = { ...local, type: 'unknown' };
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { tool_calls: [local, unknown, call] } }],
      }),
    );
    lookup.mockResolvedValue({ content: [{ type: 'text', text: 'found' }] });
    const result = await ask({
      mcp,
      functionToolCallbacks: { local: 'args => ({local: JSON.parse(args).category})' },
    });
    expect(result).toBe(
      [
        '{"local":"buttons"}',
        JSON.stringify(unknown),
        'MCP Tool Result (list_resources): [{"type":"text","text":"found"}]',
      ].join('\n'),
    );
    expect(lookup).toHaveBeenCalledOnce();
  });

  it.each([
    ['', {}],
    [undefined, {}],
    [{ category: 'buttons' }, { category: 'buttons' }],
  ])('sends model arguments %j to the discovered tool', async (args, parsed) => {
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { function_call: { name: 'list_resources', arguments: args } } }],
      }),
    );
    lookup.mockResolvedValue({ content: [] });
    expect(await ask({ mcp })).toBe('MCP Tool Result (list_resources): []');
    expect(lookup).toHaveBeenCalledExactlyOnceWith({ name: 'list_resources', arguments: parsed });
  });

  it('preserves the original tools array when none of the calls belongs to the catalog', async () => {
    const tool_calls = ['local', 'external'].map((name) => ({
      ...call,
      id: name,
      function: { ...call.function, name },
    }));
    http.mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls } }] }));
    expect(await ask({ mcp })).toEqual(tool_calls);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('reports malformed model arguments before contacting the discovered tool', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { function_call: { name: 'list_resources', arguments: 'bad' } } }],
      }),
    );
    expect(await ask({ mcp })).toMatch(/^MCP Tool Error \(list_resources\): /);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('uses the local callback with MCP disabled', async () => {
    expect(await ask({ functionToolCallbacks: { list_resources: callback } })).toBe('local result');
    expect(connect).not.toHaveBeenCalled();
  });
});
