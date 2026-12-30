import { readFile } from 'node:fs/promises';

import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpConfigInputSchema } from '../../src/contracts/providerConfig/mcp';
import { mockProcessEnv } from '../util/utils';

const moduleUrl = new URL(
  '../../examples/battle-training-mcp/battle-training-mcp.mjs',
  import.meta.url,
);

interface BattleTrainingModule {
  default: new (options?: {
    id?: string;
    config?: Record<string, unknown>;
  }) => {
    id: () => string;
    probe: (options?: { validateStarter?: string }) => Promise<Record<string, unknown>>;
    callApi: (prompt: string) => Promise<{ output?: string; error?: string }>;
  };
  DEFAULT_MCP_URL: string;
  MAX_CONTROLLER_BYTES: number;
  buildAuthHeaders: (apiKey?: string) => Record<string, string>;
  classifyArenaTools: (
    toolNames: string[],
    options?: { hasApiKey?: boolean; enableWriteTools?: boolean },
  ) => {
    enabled: string[];
    skippedAuth: string[];
    skippedWrite: string[];
    excluded: string[];
    unrecognized: string[];
  };
  stripKeyFromInputSchema: (schema: Record<string, unknown>) => {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  validateControllerSource: (
    source: string,
    theater?: string,
  ) => {
    ok: boolean;
    theater: string;
    byteSize: number;
    sha256: string;
    hasTick: boolean;
    errors: string[];
    warnings: string[];
  };
  validateMcpUrl: (url: string, options?: { allowInsecureLocal?: boolean }) => string;
}

const mod = (await import(moduleUrl.href)) as BattleTrainingModule;
const BattleTrainingMcpProvider = mod.default;

const ALL_ARENA_TOOLS = [
  { name: 'get_started', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'controller_api',
    inputSchema: { type: 'object', properties: { theater: { type: 'string' } } },
  },
  {
    name: 'get_starter',
    inputSchema: { type: 'object', properties: { theater: { type: 'string' } } },
  },
  { name: 'get_starter_sub', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'get_rules',
    inputSchema: { type: 'object', properties: { theater: { type: 'string' } } },
  },
  { name: 'get_bot', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'get_ladder', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'list_matches',
    inputSchema: { type: 'object', properties: { bot: { type: 'string' } } },
  },
  { name: 'get_match', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'list_ladders', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_cup', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } },
  { name: 'get_live', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'whoami',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  },
  {
    name: 'create_account',
    inputSchema: { type: 'object', properties: { handle: { type: 'string' } } },
  },
  {
    name: 'create_bot',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, key: { type: 'string' } },
      required: ['name', 'key'],
    },
  },
  {
    name: 'set_bot_x',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
  },
  {
    name: 'set_operator_x',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
  },
  {
    name: 'upload_version',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string' },
        source: { type: 'string' },
        key: { type: 'string' },
      },
      required: ['bot', 'source', 'key'],
    },
  },
  {
    name: 'enrol_ladder',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
  },
  {
    name: 'scrimmage',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
  },
  {
    name: 'set_payout_wallet',
    inputSchema: {
      type: 'object',
      properties: { address: { type: 'string' }, key: { type: 'string' } },
      required: ['address', 'key'],
    },
  },
];

const fetchMock = vi.fn<typeof fetch>();

function sseJsonRpc(payload: unknown): Response {
  return new Response(
    `event: message\ndata: ${JSON.stringify(payload).replace(',', ',\r\ndata: ')}\r\n\r\n`,
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

describe('examples/battle-training-mcp', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock.mockReset());
    return mockProcessEnv({ BATTLE_TRAINING_API_KEY: undefined });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('validates example YAML configs against Promptfoo MCP schema', async () => {
    const baseYaml = await readFile(
      new URL('../../examples/battle-training-mcp/promptfooconfig.yaml', import.meta.url),
      'utf8',
    );
    const parsed = yaml.load(baseYaml) as {
      providers: Array<{ id: string; config: Record<string, unknown> }>;
    };
    expect(parsed.providers).toHaveLength(1);
    expect(parsed.providers[0].id).toBe('mcp');

    const validated = McpConfigInputSchema.parse(parsed.providers[0].config);
    expect(validated.server?.url).toBe('https://api.battle.training/mcp');
    expect(validated.tools).toHaveLength(12);
    expect(validated.exclude_tools).toContain('set_payout_wallet');

    for (const file of ['promptfooconfig.preflight.yaml', 'promptfooconfig.agent.yaml']) {
      const content = await readFile(
        new URL(`../../examples/battle-training-mcp/${file}`, import.meta.url),
        'utf8',
      );
      const doc = yaml.load(content) as Record<string, unknown>;
      expect(doc).toBeTruthy();
      expect(Array.isArray(doc.tests)).toBe(true);
    }
  });

  it('enforces strict HTTPS SSRF validation with explicit loopback opt-in', () => {
    expect(mod.validateMcpUrl(mod.DEFAULT_MCP_URL)).toBe('https://api.battle.training/mcp');
    expect(mod.validateMcpUrl('http://127.0.0.1:8080/mcp', { allowInsecureLocal: true })).toBe(
      'http://127.0.0.1:8080/mcp',
    );

    const invalid = [
      '',
      'http://api.battle.training/mcp',
      'https://user:pass@api.battle.training/mcp',
      'https://api.battle.training/mcp#frag',
      'https://api.battle.training/mcp\n',
      'https://api.battle.training\\mcp',
      'http://localhost:8000/mcp',
      'https://127.0.0.1/mcp',
      'https://[::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://0x7f.0.0.1/mcp',
      'https://0177.0.0.1/mcp',
      'https://2130706433/mcp',
      'https://service.internal/mcp',
      'https://printer.local/mcp',
      'https://api.battle.training./mcp',
      'https://intranet/mcp',
    ];
    for (const bad of invalid) {
      expect(() => mod.validateMcpUrl(bad)).toThrow();
    }
  });

  it('does not treat arbitrary hostnames or string false as opt-ins', async () => {
    for (const url of [
      'https://127.0.0.1.nip.io/mcp',
      'http://127.0.0.1/mcp',
      'https://api.battle.training.evil.example/mcp',
    ]) {
      expect(
        () => new BattleTrainingMcpProvider({ config: { url, allowInsecureLocal: 'false' } }),
      ).toThrow();
    }
    const provider = new BattleTrainingMcpProvider({
      config: { enableWriteTools: 'false', apiKey: 'fixture' },
    });
    expect((await provider.callApi('{"tool":"upload_version"}')).error).toContain('blocked by');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['const tick = 0;', 'globalThis.tick = null;', 'let tick = (3);'])(
    'rejects a non-callable handler in %s',
    (source) => {
      expect(mod.validateControllerSource(source).ok).toBe(false);
    },
  );

  it.each([
    [new Response('private', { status: 503 }), 'MCP HTTP 503'],
    [
      Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'private' } }),
      'MCP RPC error',
    ],
    [Response.json({ jsonrpc: '2.0', id: 77, result: {} }), 'Missing matching'],
    [new Response('{private'), 'Invalid JSON'],
    [
      new Response('data: private\n\n', { headers: { 'content-type': 'text/event-stream' } }),
      'Invalid JSON',
    ],
    [
      new Response(': keepalive\n\n', { headers: { 'content-type': 'text/event-stream' } }),
      'Missing matching',
    ],
  ] as const)(
    'reports invalid MCP replies without echoing their body (%#)',
    async (response, message) => {
      fetchMock.mockResolvedValueOnce(response);
      const reply = await new BattleTrainingMcpProvider().callApi('{"tool":"get_started"}');
      expect(reply.error).toContain(message);
      expect(reply.error).not.toContain('private');
      expect(reply.output).toBeUndefined();
    },
  );

  it('partitions arena tools fail-closed and strips inline key from schemas', () => {
    const names = [...ALL_ARENA_TOOLS.map((t) => t.name), 'unexpected_admin_tool'];

    const keyless = mod.classifyArenaTools(names);
    expect(keyless.enabled).toHaveLength(12);
    expect(keyless.skippedAuth).toEqual(['whoami']);
    expect(keyless.skippedWrite).toHaveLength(7);
    expect(keyless.excluded).toEqual(['set_payout_wallet']);
    expect(keyless.unrecognized).toEqual(['unexpected_admin_tool']);

    const keyedWrite = mod.classifyArenaTools(names, {
      hasApiKey: true,
      enableWriteTools: true,
    });
    expect(keyedWrite.enabled).toHaveLength(20);
    expect(keyedWrite.enabled).not.toContain('set_payout_wallet');
    expect(keyedWrite.enabled).not.toContain('unexpected_admin_tool');

    const cleaned = mod.stripKeyFromInputSchema(ALL_ARENA_TOOLS[17].inputSchema);
    expect(cleaned.properties).not.toHaveProperty('key');
    expect(cleaned.required).not.toContain('key');
  });

  it('validates JS controller source while ignoring comments and strings', () => {
    const cleanJs = `
      // fetch('https://ignored.example') in comment
      const note = "require('fs') and new Function() in string";
      const tpl = \`XMLHttpRequest \${1 + 2} process.env\`;
      function tick(state) {
        const s = state.terrainSpeed || 1;
        return { moveTo: [0, 0], speed: s };
      }
    `;
    const ok = mod.validateControllerSource(cleanJs, 'armor');
    expect(ok.ok).toBe(true);
    expect(ok.hasTick).toBe(true);
    expect(ok.errors).toEqual([]);
    expect(ok.warnings).toEqual([]);

    const warn = mod.validateControllerSource('globalThis.tick = () => ({ moveTo: [1, 2] });');
    expect(warn.ok).toBe(true);
    expect(warn.warnings).toHaveLength(1);

    const badTemplateExpr = "function tick() { return `${fetch('https://evil.example')}`; }";
    const bad = mod.validateControllerSource(badTemplateExpr, 'space');
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((err) => err.includes('fetch'))).toBe(true);

    const oversized = `function tick() {} ${'a'.repeat(mod.MAX_CONTROLLER_BYTES)}`;
    expect(mod.validateControllerSource(oversized, 'sub').ok).toBe(false);
  });

  it('runs keyless Streamable HTTP probe over SSE and enforces redirect: error', async () => {
    fetchMock
      .mockResolvedValueOnce(
        sseJsonRpc({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'battle.training' } },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(
        sseJsonRpc({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: ALL_ARENA_TOOLS },
        }),
      )
      .mockResolvedValueOnce(
        sseJsonRpc({
          jsonrpc: '2.0',
          id: 3,
          result: {
            content: [
              {
                type: 'text',
                text: '```js\nfunction tick(s) { return { terrainSpeed: 1, moveTo: [0, 0] }; }\n```',
              },
            ],
          },
        }),
      );

    const provider = new BattleTrainingMcpProvider({ config: { theater: 'armor' } });
    const res = await provider.callApi(
      JSON.stringify({ tool: '__probe__', args: { validateStarter: 'armor' } }),
    );
    expect(res.error).toBeUndefined();
    const report = JSON.parse(res.output ?? '{}');
    expect(report.totalTools).toBe(21);
    expect(report.enabledCount).toBe(12);
    expect(report.payoutWalletBlocked).toBe(true);
    expect(report.unrecognized).toEqual([]);
    expect(report.keyParamExposed).toBe(false);
    expect(report.starterValidation.ok).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.redirect).toBe('error');
    }
  });

  it('blocks set_payout_wallet, inline key args, and unvalidated upload_version', async () => {
    const provider = new BattleTrainingMcpProvider({
      config: { apiKey: 'test-bearer-token', enableWriteTools: true, theater: 'armor' },
    });

    const walletRes = await provider.callApi(
      JSON.stringify({ tool: 'set_payout_wallet', args: { address: '0x1234' } }),
    );
    expect(walletRes.error).toContain('blocked');

    const inlineKeyRes = await provider.callApi(
      JSON.stringify({ tool: 'whoami', args: { key: 'leaked-key' } }),
    );
    expect(inlineKeyRes.error).toContain("Inline 'key' arguments are forbidden");

    const source = 'function tick(s) { return { terrainSpeed: 1 }; }';
    const blockedUpload = await provider.callApi(
      JSON.stringify({ tool: 'upload_version', args: { bot: 'alpha', source } }),
    );
    expect(blockedUpload.error).toContain('upload_version blocked');
    expect(fetchMock).not.toHaveBeenCalled();

    const preflight = await provider.callApi(
      JSON.stringify({ tool: 'validate_battle_controller', args: { source, theater: 'armor' } }),
    );
    expect(JSON.parse(preflight.output ?? '{}').ok).toBe(true);

    fetchMock
      .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, result: {} }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(
        Response.json({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ type: 'text', text: '{"ok":true}' }] },
        }),
      );

    const allowedUpload = await provider.callApi(
      JSON.stringify({ tool: 'upload_version', args: { bot: 'alpha', source } }),
    );
    expect(allowedUpload.error).toBeUndefined();
    expect(allowedUpload.output).toBe('{"ok":true}');

    const [, uploadInit] = fetchMock.mock.calls[2];
    expect((uploadInit?.headers as Record<string, string>).Authorization).toBe(
      'Bearer test-bearer-token',
    );
  });
});
