import { describe, expect, it } from 'vitest';
import { transformMCPConfigToClaudeCode } from '../../../src/providers/mcp/transform';

describe('Claude Agent SDK MCP validation', () => {
  const url = 'https://h.example.com/mcp?token=secret';
  const named = (name: string, command = 'mcp-server') => ({ name, command });

  it.each([
    [named('npx', 'a'), { command: 'npx' }],
    [{ path: 'first.js' }, { path: 'second.js' }],
    [
      { command: 'npx', args: ['a'] },
      { command: 'npx', args: ['b'] },
    ],
    [{ url }, { url }],
    [named('', 'first'), named('', 'second')],
    [named('__proto__', 'first'), named('__proto__', 'second')],
    [named('tools.local', 'first'), named('tools_local', 'second')],
    [{ url: 'https://mcp.example.com' }, named('https___mcp_example_com', 'local')],
    [named('claude.ai  tools ', 'first'), named('claude_ai_tools', 'second')],
  ])('rejects colliding namespaces from %j and %j', async (first, second) => {
    await expect(transformMCPConfigToClaudeCode({ servers: [first, second] })).rejects.toThrow(
      /MCP servers.*unique `name`/,
    );
  });

  it('rejects duplicate names across singular and plural selectors', async () => {
    const config = { server: named('npx', 'a'), servers: [named('npx', 'b')] };
    await expect(transformMCPConfigToClaudeCode(config)).rejects.toThrow(/MCP servers.*unique/);
  });

  it('identifies colliding servers by position without disclosing URL credentials', async () => {
    const url =
      'https://user:password@mcp.example.com/path-secret?token=query-secret#fragment-secret';
    const servers = [{ url }, named(url, 'local')];
    const expected = new Error(
      'Claude Agent SDK MCP servers 1 and 2 have colliding tool names; give each server a unique `name` using letters, numbers, hyphens, or underscores.',
    );
    for (const pair of [servers, [...servers].reverse()]) {
      await expect(transformMCPConfigToClaudeCode({ servers: pair })).rejects.toThrow(expected);
    }
  });

  it('includes __proto__ as an own entry before passing the server map to the SDK', async () => {
    const servers = await transformMCPConfigToClaudeCode({ server: named('__proto__') });
    expect(Object.keys(servers)).toEqual(['__proto__']);
    expect(servers.__proto__).toEqual({ type: 'stdio', command: 'mcp-server', args: [] });
  });

  it.each([true, false, undefined])(
    'forwards alwaysLoad %s to url, command and path servers',
    async (alwaysLoad) => {
      const servers = await transformMCPConfigToClaudeCode({
        servers: [
          { name: 'remote', url, alwaysLoad },
          { name: 'command', command: 'npx', args: ['mcp-server'], alwaysLoad },
          { name: 'script', path: 'server.js', alwaysLoad },
        ],
      });
      const forwarded = alwaysLoad === undefined ? {} : { alwaysLoad };
      expect(servers).toStrictEqual({
        remote: { type: 'http', url, headers: {}, ...forwarded },
        command: { type: 'stdio', command: 'npx', args: ['mcp-server'], ...forwarded },
        script: { type: 'stdio', command: process.execPath, args: ['server.js'], ...forwarded },
      });
    },
  );

  it.each([{ tools: ['safe'] }, { tools: [] }, { exclude_tools: ['dangerous'] }])(
    'rejects unsupported filters %j instead of exposing unfiltered tools',
    async (filters) => {
      await expect(
        transformMCPConfigToClaudeCode({ server: { command: 'node' }, ...filters }),
      ).rejects.toThrow(/does not support MCP tool allowlists or/);
    },
  );

  it('requires a transport for each enabled server', async () => {
    await expect(transformMCPConfigToClaudeCode({ enabled: true, server: {} })).rejects.toThrow(
      'Either command or path or url must be specified for MCP server',
    );
  });

  it.each([
    { server: { command: 'node', path: 42 } },
    { server: { command: 'node', url: 123 } },
    { server: { command: 'node', env: ['array'] } },
    { server: { command: 'node', alwaysLoad: 'true' } },
  ])('rejects malformed MCP config %j', async (config) => {
    await expect(transformMCPConfigToClaudeCode(config)).rejects.toThrow(
      /MCP configuration is malformed/,
    );
  });
});
