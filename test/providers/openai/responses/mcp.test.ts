import { describe, expect, it } from 'vitest';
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

  const completed = { ...lookup, output: 'Page 42', error: null };
  const search = {
    type: 'tool_search_call',
    status: 'completed',
    execution: 'server',
    call_id: null,
  };
  const root = { agent_name: '/root' };
  const child = { agent_name: '/root/research' };
  const preamble = createResponseMessage('Checking the wiki.');
  it.each([
    { items: [preamble, completed], final: true },
    { items: [preamble, { ...completed, output: '' }], final: true },
    { items: [{ ...completed, status: 'completed' }], final: true },
    { items: [preamble, { type: 'mcp_list_tools', tools: [{ name: 'lookup' }] }], final: true },
    { items: [preamble, search], final: true },
    { items: [preamble, { ...search, type: 'tool_search_output', tools: [] }], final: true },
    { items: [{ ...completed, status: 'calling' }], final: false },
    { items: [{ ...search, status: 'in_progress' }], final: false },
    { items: [lookup], final: false },
    { items: [{ ...lookup, agent: root, status: 'in_progress' }], final: false },
    { items: [{ ...lookup, agent: child, status: 'calling' }], final: false },
    { items: [{ ...lookup, agent: root }], final: false },
    { items: [{ ...search, agent: child, status: 'incomplete' }], final: false },
    { items: [{ ...completed, agent: root }], final: true },
    { items: [{ ...completed, agent: child }], final: true },
    { items: [completed, preamble], final: false },
    { items: [preamble, { ...completed, error: 'Missing' }], final: false },
    { items: [preamble, lookup], final: false },
    { items: [{ ...search, execution: 'client', call_id: 'search' }], final: false },
    ...[
      'mcp_approval_request',
      'computer_call',
      'shell_call',
      'local_shell_call',
      'apply_patch_call',
    ].map((type) => ({ items: [{ ...lookup, type }], final: false })),
  ])('checks a binary verdict after $items', async ({ items, final }) => {
    const tool = items.find((item) => 'execution' in item);
    const execution =
      tool && 'execution' in tool && (tool.execution === 'client' ? 'client' : 'server');
    const multiAgent = items.some((item) => 'agent' in item);
    const judge = responses(
      {
        ...(multiAgent && { passthrough: { multi_agent: { enabled: true } } }),
        tools: execution ? [{ type: 'tool_search', execution }] : [mcp],
      },
      multiAgent ? 'gpt-6.2-sol' : undefined,
    );
    const message = {
      ...createResponseMessage('{"pass":false,"reason":"No match"}'),
      ...(multiAgent && { agent: root, phase: 'final_answer', status: 'completed' }),
    };
    for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
      reply({ status: 'completed', output: [...items, message] });
      const result = await runAssertion({
        assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
        test: { options: { provider: judge } },
        providerResponse: { output: 'cat' },
      });
      if (final) {
        expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason: 'No match' });
      } else {
        expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
      }
    }
  });

  it.each([
    {
      tools: [{ ...mcp, require_approval: 'never' as const }],
      outcome: { output: 'Page 42', error: null },
      rendered: 'MCP Tool Result (lookup): Page 42',
      pass: true,
      reason: 'MCP tool call succeeded for lookup',
    },
    {
      tools: undefined,
      outcome: { output: null, error: 'Repository missing' },
      rendered: 'MCP Tool Error (lookup): Repository missing',
      pass: false,
      reason: 'MCP tool call failed for lookup: Repository missing',
    },
  ])(
    'grades the rendered $outcome with accompanying assistant text',
    async ({ tools, outcome, rendered, pass, reason }) => {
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
      expect(result).toMatchObject({ pass, reason: expect.stringContaining(reason) });
    },
  );
});
