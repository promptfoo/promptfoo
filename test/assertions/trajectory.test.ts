import { describe, expect, it } from 'vitest';
import { createTrace, runTraceAssertion } from '../factories/trace';

import type { Assertion } from '../../src/types/index';

function verdict(pass: boolean, reason: string) {
  return { pass, score: pass ? 1 : 0, reason: expect.stringContaining(reason) };
}

const toolSpan = (name: string, args?: string) => ({
  name: `tool ${name.trim()}`,
  attributes: { 'tool.name': name, 'tool.arguments': args },
});

const trace = createTrace([
  { name: 'chat gpt-5', attributes: { 'promptfoo.provider.id': 'openai:gpt-5' } },
  toolSpan('search_orders', '{"order_id":"123","include_history":false}'),
  {
    name: 'mcp inventory/search_inventory',
    attributes: {
      'codex.item.type': 'mcp_tool_call',
      'codex.mcp.server': 'inventory',
      'codex.mcp.tool': 'search_inventory',
      'codex.mcp.input': '{"query":"quantum computing","limit":3}',
    },
  },
  {
    name: 'tool.call',
    attributes: {
      'tool.name': 'compose_reply',
      'tool.args': { tone: 'friendly', citations: ['doc_1', 'doc_2'] },
    },
  },
  {
    name: 'exec ls',
    attributes: { 'codex.item.type': 'command_execution', 'codex.command': 'ls -la' },
  },
  { name: 'reasoning_plan', attributes: { 'reasoning.step': 'plan' } },
]);

describe('trajectory:tool-used', () => {
  const type = 'trajectory:tool-used';
  const inverse = 'not-trajectory:tool-used';

  it('requires a trace', async () => {
    await expect(runTraceAssertion({ type, value: 'search_orders' })).rejects.toThrow(
      'No trace data',
    );
  });

  it.each([
    [type, 'search_orders', true, 'Observed required tool(s): search_orders'],
    [type, ['search_orders', 'missing_tool'], false, 'Missing required tool(s): missing_tool'],
    [
      inverse,
      ['missing_tool', 'compose_reply'],
      false,
      'Forbidden tool(s) were used: compose_reply',
    ],
    [inverse, 'missing_tool', true, 'Forbidden tool(s) were not used: missing_tool'],
    [inverse, { name: 'missing_tool', min: 1 }, true, 'forbidden match condition'],
  ] as const)('grades %s against %j', async (type, value, pass, reason) => {
    const assertion = { type, value };
    const result = await runTraceAssertion(assertion, trace);
    expect(result).toMatchObject({
      assertion,
      ...verdict(pass, reason),
    });
  });

  it('counts only matching tool calls and includes both bounds', async () => {
    const pattern = 'search*';
    const result = await runTraceAssertion({ type, value: { pattern, min: 2, max: 2 } }, trace);
    expect(result).toMatchObject({ pass: true, score: 1 });
    expect(result.reason).toContain('tool:search_orders, tool:search_inventory');
    expect(await runTraceAssertion({ type, value: { pattern, max: 1 } }, trace)).toMatchObject({
      pass: false,
    });
    expect(await runTraceAssertion({ type, value: { pattern, min: 1 } }, trace)).toMatchObject({
      pass: true,
    });
  });

  it.each([
    [123, 'string, string array, or object'],
    [{ min: 1 }, 'name or pattern'],
  ])('rejects invalid matcher %j', async (value, message) => {
    await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow(message);
  });
});

describe('trajectory:tool-sequence', () => {
  const type = 'trajectory:tool-sequence';
  const inverse = 'not-trajectory:tool-sequence';
  const steps = ['search_orders', 'compose_reply'];
  const reversed = ['compose_reply', 'search_orders'];

  it.each([
    [type, steps, true, 'tool:search_orders, tool:compose_reply'],
    [type, reversed, false, '"search_orders" was not observed in order'],
    [type, ['search_orders', 'search_orders'], false, '"search_orders" was not observed in order'],
    [
      type,
      { mode: 'exact', steps },
      false,
      'tool:search_orders, tool:search_inventory, tool:compose_reply',
    ],
    [inverse, steps, false, 'Forbidden tool sequence was observed'],
    [inverse, reversed, true, 'Forbidden tool sequence was not observed'],
  ] as const)(
    'grades %s against %j with an intervening tool call',
    async (type, value, pass, reason) => {
      const assertion = { type, value };
      expect(await runTraceAssertion(assertion, trace)).toMatchObject({
        assertion,
        ...verdict(pass, reason),
      });
    },
  );

  it('grades the exact invocation sequence without the tools advertised by the chat span (#9523)', async () => {
    const definitions = JSON.stringify([
      { type: 'function', name: 'orders', description: 'List orders' },
      { type: 'function', name: 'order_rows', description: 'List order rows' },
    ]);
    const calls = createTrace([
      { name: 'chat gpt-4o-mini', attributes: { 'gen_ai.tool.definitions': definitions } },
      { name: 'execute_tool', attributes: { 'gen_ai.tool.name': 'order_rows' } },
      { name: 'invoke', attributes: { 'app.tool': 'lookup_customer' } },
    ]);
    const value = { mode: 'exact', steps: ['order_rows', 'lookup_customer'] };
    expect(await runTraceAssertion({ type, value }, calls)).toMatchObject({ pass: true, score: 1 });
  });

  it('uses timestamp order and retains input order for tied timestamps (#8140)', async () => {
    const calls = createTrace([
      { ...toolSpan('finalize'), startTime: 20 },
      { ...toolSpan('review'), startTime: 10, endTime: 18 },
      { ...toolSpan('search_orders'), startTime: 10, endTime: 15 },
      { ...toolSpan('compose_reply'), startTime: 10, endTime: 15 },
    ]);
    const value = { mode: 'exact', steps: [...steps, 'review', 'finalize'] };
    expect(await runTraceAssertion({ type, value }, calls)).toMatchObject({
      pass: true,
      score: 1,
      reason: expect.stringContaining(
        'tool:search_orders, tool:compose_reply, tool:review, tool:finalize',
      ),
    });
    expect(
      await runTraceAssertion(
        { type, value: { ...value, steps: [...reversed, 'review', 'finalize'] } },
        calls,
      ),
    ).toMatchObject({ pass: false });
  });

  it.each([
    ['search_orders', 'array or object'],
    [{ steps: [] }, 'at least one expected step'],
    [[{ type: 'tool' }, 'compose_reply'], 'step 1 must include a name or pattern'],
  ])('rejects invalid sequence %j', async (value, message) => {
    await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow(message);
  });
});

describe('trajectory:tool-args-match', () => {
  const type = 'trajectory:tool-args-match';
  const inverse = 'not-trajectory:tool-args-match';
  const order = { name: 'search_orders', args: { order_id: '123' } };
  const exact = { name: 'orders', mode: 'exact', args: { status: 'Q' } };
  const matchOrder = (observed: object | string, value: Assertion['value']) => {
    const args = typeof observed === 'string' ? observed : JSON.stringify(observed);
    return runTraceAssertion({ type, value }, createTrace([toolSpan('orders', args)]));
  };

  it.each(['ai.toolCall.args', 'ai.toolCall.arguments', 'ai.toolCall.input'])(
    'grades arguments from Vercel %s',
    async (key) => {
      const vercel = createTrace([
        {
          name: 'ai.toolCall',
          attributes: {
            'ai.toolCall.name': 'search_orders',
            [key]: '{"order_id":"123","include_history":false}',
            'ai.toolCall.result': '{"status":"ok"}',
          },
        },
      ]);
      const value = {
        name: 'ai.toolCall',
        mode: 'exact',
        args: { order_id: '123', include_history: false },
      };
      const result = await runTraceAssertion({ type, value }, vercel);
      expect(result).toMatchObject(verdict(true, 'tool:search_orders'));
      expect(result.reason).toContain('"include_history":false');
    },
  );

  it.each([
    [['doc_1', 'doc_2'], true],
    [['doc_2', 'doc_1'], false],
    [['doc_1'], false],
  ])('checks array order and length in a partial match for %j', async (citations, pass) => {
    const value = { name: 'compose_reply', args: { citations } };
    expect(await runTraceAssertion({ type, value }, trace)).toMatchObject({
      pass,
      score: pass ? 1 : 0,
    });
  });

  it.each([
    ['compose_*', { tone: 'friendly', citations: ['doc_1', 'doc_2'] }, 'compose_reply'],
    ['mcp inventory/search_*', { query: 'quantum computing', limit: 3 }, 'search_inventory'],
  ])('accepts the arguments alias and matches %s in exact mode', async (pattern, args, name) => {
    const value = { pattern, mode: 'exact', arguments: args };
    expect(await runTraceAssertion({ type, value }, trace)).toMatchObject(
      verdict(true, `(exact) on tool:${name}`),
    );
  });

  it('explains a payload mismatch with expected and observed arguments', async () => {
    const value = { ...order, args: { order_id: '999' } };
    const result = await runTraceAssertion({ type, value }, trace);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('"order_id":"999"');
    expect(result.reason).toContain('"order_id":"123"');
  });

  it('keeps ordinary tool diagnostics while hiding structured credentials', async () => {
    const args = { status: 'Q', apiKey: 'fixture-secret' };
    const result = await matchOrder(args, exact);
    expect(result).toMatchObject(verdict(false, '"status":"Q","apiKey":"[REDACTED]"'));
    expect(result.reason).not.toContain('fixture-secret');
  });

  it('distinguishes absent calls from absent arguments', async () => {
    const assertion = { type, value: order } as const;
    const other = createTrace([toolSpan('different')]);
    const required = await runTraceAssertion(assertion, other);
    expect(required).toMatchObject(verdict(false, 'No tool call matched "search_orders"'));
    expect(required.reason).toContain('tool:different');
    expect(await runTraceAssertion({ ...assertion, type: inverse }, other)).toMatchObject({
      pass: true,
      score: 1,
    });
    expect(
      await runTraceAssertion(assertion, createTrace([toolSpan('search_orders')])),
    ).toMatchObject(verdict(false, 'no arguments were captured'));
  });

  const invalidDefaults = 'defaults must be an object';
  const invalidIgnore = 'ignore must be a non-empty string';
  it.each([
    ['search_orders', 'object value'],
    [{ args: {} }, 'name or pattern'],
    [{ name: 'orders' }, 'args or arguments'],
    [{ ...order, mode: 'excat' }, 'partial" or "exact'],
    [{ ...order, defaults: null }, invalidDefaults],
    [{ ...order, defaults: ['include_history'] }, invalidDefaults],
    [{ ...order, defaults: 'include_history' }, invalidDefaults],
    [{ ...order, defaults: 1 }, invalidDefaults],
    [{ ...order, ignore: [5] }, invalidIgnore],
    [{ ...order, ignore: [''] }, invalidIgnore],
    [{ ...order, ignore: [null] }, invalidIgnore],
    [{ ...order, ignore: [{ request_id: true }] }, invalidIgnore],
  ])('rejects malformed matcher %j', async (value, message) => {
    await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow(message);
  });

  describe('defaults', () => {
    const pagination = { ...exact, defaults: { page: 1, page_size: 5 } };

    it('selects the matching retry and reports its stripped default keys', async () => {
      const attempts = createTrace([
        toolSpan('orders', '{"status":"Q","page":2,"page_size":0}'),
        toolSpan('orders', '{"status":"Q","page":1,"page_size":5}'),
      ]);
      const result = await runTraceAssertion({ type, value: pagination }, attempts);
      expect(result).toMatchObject(verdict(true, 'Ignored default argument(s): page, page_size'));
      expect(result.reason).toContain('"page_size":5');
    });

    it.each([
      [{ status: 'Q' }, true],
      [{ status: 'Q', page: 1 }, true],
      [{ status: 'Q', page: 2 }, false],
      [{ status: 'Q', pagination: { page: 1 } }, false],
    ])('checks top-level defaults against %j', async (observed, pass) => {
      expect(await matchOrder(observed, pagination)).toMatchObject({ pass });
    });

    it('retains an unknown key alongside a matching default', async () => {
      expect(
        await matchOrder({ status: 'Q', page: 1, delete_database: true }, pagination),
      ).toMatchObject(verdict(false, 'delete_database'));
    });

    it('supports false defaults through the arguments alias', async () => {
      const value = {
        name: 'search_orders',
        mode: 'exact',
        arguments: order.args,
        defaults: { include_history: false },
      };
      expect(await runTraceAssertion({ type, value }, trace)).toMatchObject(
        verdict(true, 'Ignored default argument(s): include_history'),
      );
      expect(
        await runTraceAssertion({ type, value: { ...value, defaults: {} } }, trace),
      ).toMatchObject({ pass: false });
    });

    it('requires a complete match for structured defaults and accepts null', async () => {
      const value = {
        ...exact,
        defaults: { cursor: null, sort: { field: 'created', order: 'desc' } },
      };
      const observed = { status: 'Q', cursor: null, sort: { order: 'desc', field: 'created' } };
      expect(await matchOrder(observed, value)).toMatchObject({ pass: true });
      expect(
        await matchOrder({ ...observed, sort: { ...observed.sort, limit: 1 } }, value),
      ).toMatchObject({ pass: false });
    });

    it.each(['partial', 'exact'])(
      'strips an observed default before checking required %s arguments',
      async (mode) => {
        const args = { status: 'Q', page: 1 };
        expect(await matchOrder(args, { ...pagination, mode, args })).toMatchObject({
          pass: false,
        });
      },
    );

    it('keeps partial matching when an extra argument differs from its default', async () => {
      const result = await runTraceAssertion(
        { type, value: { ...order, defaults: { include_history: true } } },
        trace,
      );
      expect(result.pass).toBe(true);
      expect(result.reason).not.toContain('Ignored default');
    });

    it('compares a literal "*" default by value (#9842)', async () => {
      const value = { ...exact, defaults: { fields: '*' } };
      expect(await matchOrder({ status: 'Q', fields: '*' }, value)).toMatchObject(
        verdict(true, 'Ignored default argument(s): fields'),
      );
      expect(await matchOrder({ status: 'Q', fields: 'ssn,password' }, value)).toMatchObject({
        pass: false,
      });
    });
  });

  describe('ignore', () => {
    it('matches nested object subsets after ignoring a bare key in the expected payload', async () => {
      const value = {
        name: 'orders',
        args: { status: 'Q', items: [{ sku: 'ABC' }], request_id: 'expected' },
        ignore: 'request_id',
      };
      const observed = { status: 'Q', items: [{ sku: 'ABC', price: 25 }], extra: 1 };
      expect(await matchOrder(observed, value)).toMatchObject({ pass: true });
    });

    it('reports ignored keys alongside defaults in exact mode', async () => {
      const value = {
        ...exact,
        args: { status: 'Q', request_id: 'expected' },
        defaults: { page_size: 5, page: { number: 3 } },
        ignore: ['request_id', 'cursor', 'attempt', 'page'],
      };
      const result = await matchOrder(
        {
          status: 'Q',
          page_size: 5,
          request_id: 'different',
          cursor: null,
          attempt: 0,
          page: { number: 3 },
        },
        value,
      );
      expect(result.pass).toBe(true);
      expect(result.reason).toContain('Ignored argument(s): request_id, cursor, attempt, page');
      expect(result.reason).toMatch(/Ignored default argument\(s\): page_size$/);
    });

    it('applies * and ? globs to the observed keys', async () => {
      const value = { ...exact, ignore: ['*_id', 'v?'] };
      const observed = { status: 'Q', request_id: 'a1', order_id: 'b2', v1: 'x' };
      expect(await matchOrder(observed, value)).toMatchObject(
        verdict(true, 'request_id, order_id'),
      );
      expect(await matchOrder({ ...observed, v12: 'x' }, value)).toMatchObject({ pass: false });
    });

    it.each([
      ['request', { request_id: 1 }],
      ['request_id', { REQUEST_ID: 1 }],
      ['request_id', { request_id: 1, delete_database: true }],
      ['*_id', { request_id: 1, delete_database: true }],
    ])('keeps unexpected arguments outside %s in %j', async (ignore, args) => {
      expect(
        await matchOrder({ status: 'Q', ...args }, { ...exact, ignore: [ignore] }),
      ).toMatchObject({ pass: false });
    });
  });

  it('preserves unexpected __proto__ keys while stripping defaults and ignored arguments', async () => {
    const value = { ...exact, defaults: { page: 1 }, ignore: ['request_id'] };
    const observed = '{"status":"Q","__proto__":{"polluted":true},"request_id":"abc","page":1}';
    expect(await matchOrder(observed, value)).toMatchObject({ pass: false });
    expect({}).not.toHaveProperty('polluted');
  });

  it('preserves a top-level array when applying defaults and ignore', async () => {
    const value = { ...exact, args: ['a', 'b'], defaults: { 0: 'a' }, ignore: ['1'] };
    expect(await matchOrder(['a', 'b'], value)).toMatchObject({ pass: true });
    expect(await matchOrder(['a', 'c'], value)).toMatchObject({ pass: false });
  });

  it('inverts a match after applying defaults and ignore', async () => {
    const observed = createTrace([
      toolSpan('orders', '{"status":"Q","page":1,"request_id":"abc"}'),
    ]);
    const value = { ...exact, defaults: { page: 1 }, ignore: ['request_id'] };
    const result = await runTraceAssertion({ type: inverse, value }, observed);
    expect(result).toMatchObject(verdict(false, 'Forbidden argument match for tool "orders"'));
    expect(result.reason).toContain('"request_id":"abc"');
  });
});

describe('shell tool calls', () => {
  const used = 'trajectory:tool-used';
  const notUsed = 'not-trajectory:tool-used';
  const sequence = 'trajectory:tool-sequence';
  const calls = createTrace([
    toolSpan('search_orders', '{"order_id":"123"}'),
    toolSpan('exec_command', '{"cmd":"cat search_notes.md","workdir":"/tmp"}'),
    toolSpan('bash', '{"command":"rm -rf build"}'),
    toolSpan('compose_reply'),
    { name: 'exec ls', attributes: { 'codex.command': 'ls -la' } },
  ]);
  const configured = { ...calls, metadata: { commandToolNames: ['bash'] } };

  it.each([
    [used, 'exec_command', true, 'Actual tools: tool:search_orders, tool:exec_command'],
    [notUsed, 'exec_command', false, 'Forbidden tool(s) were used: exec_command'],
    [notUsed, { name: 'exec_command' }, false, 'matched 1 time(s)'],
    [used, { pattern: '*', min: 4, max: 4 }, true, 'tool:exec_command, tool:bash'],
    [used, { pattern: 'search*', min: 1, max: 1 }, true, 'Matches: tool:search_orders'],
    [notUsed, ['cat', 'cat *', 'ls'], true, 'Forbidden tool(s) were not used'],
    [sequence, ['search_orders', 'exec_command', 'compose_reply'], true, 'tool:exec_command'],
    [
      sequence,
      { mode: 'exact', steps: ['search_orders', 'compose_reply'] },
      false,
      'tool:search_orders, tool:exec_command, tool:bash, tool:compose_reply',
    ],
    [
      'trajectory:tool-args-match',
      { name: 'exec_command', args: { workdir: '/tmp' } },
      true,
      'Args: [REDACTED]',
    ],
    [
      'not-trajectory:tool-args-match',
      { name: 'bash', args: { command: 'rm -rf build' } },
      false,
      'Forbidden argument match for tool "bash"',
    ],
  ] as const)('grades %s against %j', async (type, value, pass, reason) => {
    // Listing a tool in commandToolNames must not change the verdict.
    for (const trace of [calls, configured]) {
      expect(await runTraceAssertion({ type, value } as Assertion, trace)).toMatchObject(
        verdict(pass, reason),
      );
    }
  });

  it('leaves secrets out of the reason but still matches on them', async () => {
    const args = { cmd: 'pwd', env: { API_KEY: 'hunter2', LANG: 'C' } };
    const trace = createTrace([toolSpan('exec_command', JSON.stringify(args))]);
    const type = 'trajectory:tool-args-match';

    for (const [assertionType, expected, pass] of [
      [type, { cmd: 'pwd' }, true],
      [type, { env: args.env }, true],
      [type, { cmd: 'ls' }, false],
      [`not-${type}`, { cmd: 'pwd' }, false],
      [`not-${type}`, { cmd: 'ls' }, true],
    ] as const) {
      const value = { name: 'exec_command', args: expected };
      const result = await runTraceAssertion({ type: assertionType, value } as Assertion, trace);
      expect(result).toMatchObject(verdict(pass, '[REDACTED]'));
      expect(result.reason).not.toContain('hunter2');
    }
  });

  it.each([
    { cmd: 'curl -H "Authorization: Bearer fixture-secret" https://example.test' },
    { command: ['deploy', '--token', 'fixture-secret'] },
    { commands: ['export API_KEY=fixture-secret', 'run'] },
  ])('matches shell payloads without exporting their contents in reasons', async (args) => {
    const trace = createTrace([toolSpan('shell', JSON.stringify(args))]);
    for (const [expected, pass] of [
      [args, true],
      [{ cmd: 'run expected-fixture-secret' }, false],
    ] as const) {
      const result = await runTraceAssertion(
        { type: 'trajectory:tool-args-match', value: { name: 'shell', args: expected } },
        trace,
      );
      expect(result.pass).toBe(pass);
      expect(result.reason).not.toContain('fixture-secret');
    }
  });

  it.each([
    'gen_ai.tool.type',
    'gen_ai.request.tool_choice.function.name',
    'gen_ai.request.function_call.name',
    'tools[0].function.name',
    'gen_ai.tool.call.id',
    'tool.description',
    'tool.name.extra',
    'code.function.name',
    'notatoolcallname',
    'gen_ai.tool.definitions.0.function.name',
    'tool.result.tool.name',
  ])('does not infer shell use from %s on a command span', async (key) => {
    const trace = createTrace([{ name: 'run', attributes: { [key]: 'shell', command: 'pwd' } }]);
    expect((await runTraceAssertion({ type: used, value: 'shell' }, trace)).pass).toBe(false);
  });

  it.each([
    'tool.call.name',
    'gen_ai.function_call.name',
    'vendorToolName',
    'app.tools.tool.call.name',
    'tool_calls.0.function.name',
  ])('recognizes %s attributes', async (key) => {
    const trace = createTrace([{ name: 'run', attributes: { [key]: 'shell', command: 'pwd' } }]);
    expect((await runTraceAssertion({ type: used, value: 'shell' }, trace)).pass).toBe(true);
  });

  it.each([false, true])('hides bash arguments with command classification %s', async (enabled) => {
    const payload = { command: ['deploy', '--token', 'fixture-private'] };
    const calls = createTrace([toolSpan('bash', JSON.stringify(payload))]);
    const trace = { ...calls, metadata: { commandToolNames: enabled ? ['bash'] : [] } };
    for (const [args, pass] of [
      [{}, true],
      [payload, true],
      [{ command: ['other'] }, false],
    ] as const) {
      const value = { name: 'bash', args };
      for (const prefix of ['', 'not-']) {
        const assertion = { type: `${prefix}trajectory:tool-args-match`, value } as Assertion;
        const result = await runTraceAssertion(assertion, trace);
        expect(result.pass).toBe(prefix ? !pass : pass);
        expect(result.reason).not.toContain('fixture-private');
      }
    }
  });

  it('does not disclose ignored argument names from a shell call', async () => {
    const trace = createTrace([toolSpan('shell', '{"cmd":"pwd","ticket-private":1}')]);
    const value = { name: 'shell', args: { cmd: 'pwd' }, mode: 'exact', ignore: 'ticket-*' };
    const result = await runTraceAssertion({ type: 'trajectory:tool-args-match', value }, trace);
    expect(result.pass).toBe(true);
    expect(result.reason).not.toContain('ticket-private');
  });

  it('matches shell tools only by tool name even when arguments are missing', async () => {
    const trace = createTrace([{ ...toolSpan('exec_command'), name: 'git status' }]);
    expect((await runTraceAssertion({ type: used, value: 'exec_command' }, trace)).pass).toBe(true);
    expect((await runTraceAssertion({ type: used, value: 'git*' }, trace)).pass).toBe(false);
  });

  it('does not match a span named after its command by that command', async () => {
    const trace = createTrace([
      { ...toolSpan('exec_command', '{"cmd":"git status"}'), name: 'git status' },
    ]);

    for (const [value, pass, reason] of [
      ['git status', true, 'Forbidden tool(s) were not used: git status'],
      ['git*', true, 'Forbidden tool(s) were not used: git*'],
      ['exec_command', false, 'Forbidden tool(s) were used: exec_command'],
    ] as const) {
      expect(await runTraceAssertion({ type: notUsed, value }, trace)).toMatchObject(
        verdict(pass, reason),
      );
    }
  });
});

describe('trajectory:step-count', () => {
  const type = 'trajectory:step-count';

  it.each(['process.command', 'process.command_line', 'process.command_args'])(
    'does not count %s as a command on a chat span',
    async (key) => {
      const chat = createTrace([{ name: 'chat', attributes: { [key]: 'node worker.js' } }]);
      const value = { type: 'command', max: 0 };
      expect(await runTraceAssertion({ type, value }, chat)).toMatchObject(
        verdict(true, 'Matched 0 trajectory step'),
      );
    },
  );

  it('uses the shell payload even when process metadata precedes the tool attributes', async () => {
    const calls = createTrace([
      {
        name: 'execute_tool',
        attributes: {
          'process.command': 'node',
          'process.command_args': ['node', 'worker.js'],
          'gen_ai.tool.name': 'exec_command',
          'agent.input': '{"cmd":"git status"}',
        },
      },
    ]);
    const value = { type: 'command', pattern: 'git status', min: 1 };
    expect(await runTraceAssertion({ type, value }, calls)).toMatchObject(
      verdict(true, 'command:git status'),
    );
  });

  it.each([
    [
      'exec_command',
      '{"cmd":"cat repo/tickets/TICKET-014.md","workdir":"/tmp/ws"}',
      'exec_command',
      'cat repo/tickets/TICKET-014.md',
    ],
    ['local_shell', '{"command":"ls -la /tmp","timeout":30}', 'tool local_shell', 'ls -la /tmp'],
    [
      'shell',
      '{"commands":["cat skills/discount-review/SKILL.md","python3 skills/discount-review/scripts/analyze_discount_policy.py skill_fixture/repo"]}',
      'cat',
      'cat skills/discount-review/SKILL.md; python3 skills/discount-review/scripts/analyze_discount_policy.py skill_fixture/repo',
    ],
    [
      'exec_command',
      '{"cmd":["python","-m","pytest"],"workdir":"/ws"}',
      'python',
      'python -m pytest',
    ],
    [' Shell ', '{"cmd":"pwd"}', 'Shell', 'pwd'],
  ])('counts %s with payload %s by its %s alias', async (tool, args, alias, command) => {
    const calls = createTrace([toolSpan(tool, args)]);
    for (const pattern of [alias, command]) {
      const value = { type: 'command', pattern, min: 1, max: 1 };
      expect(await runTraceAssertion({ type, value }, calls)).toMatchObject(
        verdict(true, `command:${command}`),
      );
    }
  });

  it('extends built-in command tools with configured names and requires a command payload', async () => {
    const calls = createTrace([
      toolSpan('bash', '{"cmd":"pytest tests/"}'),
      toolSpan('exec_command', '{"workdir":"/tmp"}'),
      toolSpan('shell', '{"cmd":"echo hello"}'),
    ]);
    const configured = { ...calls, metadata: { commandToolNames: [123, '', '  ', ' BASH '] } };
    const assertion = { type, value: { type: 'tool', min: 1, max: 1 } } as const;
    expect(await runTraceAssertion(assertion, calls)).toMatchObject(
      verdict(false, 'tool:bash, tool:exec_command'),
    );
    expect(await runTraceAssertion(assertion, configured)).toMatchObject(
      verdict(true, 'tool:exec_command'),
    );
    const value = { type: 'command', min: 2, max: 2 };
    expect(await runTraceAssertion({ type, value }, configured)).toMatchObject(
      verdict(true, 'command:pytest tests/, command:echo hello'),
    );
  });

  it('keeps a generic SQL query out of search results', async () => {
    const calls = createTrace([
      { name: 'sql.query', attributes: { query: 'SELECT * FROM users' } },
      { name: 'document_search', attributes: { query: 'refund policy' } },
      toolSpan('lookup'),
    ]);
    const value = { type: ['span', 'search'], min: 2, max: 2 };
    expect(await runTraceAssertion({ type, value }, calls)).toMatchObject(
      verdict(true, 'span:sql.query, search:refund policy'),
    );
  });

  it.each([
    [{ type: 'command', pattern: 'ls', min: 1, max: 1 }, 'command:ls -la'],
    [{ type: 'span', min: 1, max: 1 }, 'span:chat gpt-5'],
    [{ pattern: 'reasoning', min: 1 }, 'reasoning:reasoning_plan'],
    [{ type: 'tool', max: 3 }, 'tool:search_orders, tool:search_inventory, tool:compose_reply'],
  ])('counts steps selected by %j', async (value, matches) => {
    const assertion = { type, value } as const;
    expect(await runTraceAssertion(assertion, trace)).toMatchObject({
      assertion,
      ...verdict(true, matches),
    });
  });

  it('negates the forbidden count range', async () => {
    const result = await runTraceAssertion(
      { type: 'not-trajectory:step-count', value: { type: 'tool', min: 4 } },
      trace,
    );
    expect(result).toMatchObject(verdict(true, 'forbidden range'));
  });

  it.each([
    [{ type: 'tool' }, 'min or max'],
    ['tool', 'object value'],
  ])('rejects invalid bounds %j', async (value, message) => {
    await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow(message);
  });
});

it('counts multiline commands that match a wildcard', async () => {
  const trace = createTrace([toolSpan('exec_command', JSON.stringify({ cmd: 'echo before\nls' }))]);
  const value = { type: 'command', pattern: 'echo*ls', min: 1 };
  expect(await runTraceAssertion({ type: 'trajectory:step-count', value }, trace)).toMatchObject({
    pass: true,
  });
});
