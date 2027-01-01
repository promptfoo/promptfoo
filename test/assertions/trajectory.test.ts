import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { handleTrajectoryToolArgsMatch } from '../../src/assertions/trajectory';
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

describe('template variable rendering', () => {
  afterEach(() => vi.unstubAllEnvs());

  const runWithVars = (assertion: Assertion, vars: Record<string, any>, customTrace = trace) =>
    runAssertion({
      assertion,
      test: { vars },
      vars,
      providerResponse: { output: '' },
      traceId: customTrace.traceId,
      traceData: customTrace,
    });

  it('renders {{ var }} in trajectory:tool-args-match args matching docs example', async () => {
    const assertion: Assertion = {
      type: 'trajectory:tool-args-match',
      value: {
        name: 'search_orders',
        args: { order_id: '{{ order_id }}' },
      },
    };

    const passResult = await runWithVars(assertion, { order_id: '123' });
    expect(passResult).toMatchObject(verdict(true, 'tool:search_orders'));
    expect(assertion.value).toEqual({
      name: 'search_orders',
      args: { order_id: '{{ order_id }}' },
    });

    const failResult = await runWithVars(assertion, { order_id: '999' });
    expect(failResult).toMatchObject(verdict(false, '"order_id":"999"'));
    expect(failResult.reason).not.toContain('{{ order_id }}');
  });

  it('renders templated matcher, nested args, defaults, and ignore while preserving primitives', async () => {
    const customTrace = createTrace([
      toolSpan(
        'compose_reply',
        JSON.stringify({
          tone: 'friendly',
          count: 3,
          dryRun: false,
          cursor: null,
          citations: ['doc_1', 'doc_2'],
          nested: { region: 'us-east' },
          env: 'prod',
          request_id: 'req-42',
        }),
      ),
    ]);
    const assertion: Assertion = {
      type: 'trajectory:tool-args-match',
      value: {
        pattern: '{{ prefix }}_*',
        mode: 'exact',
        args: {
          tone: '{{ expectedTone }}',
          count: 3,
          dryRun: false,
          cursor: null,
          citations: ['{{ firstDoc }}', 'doc_2'],
          nested: { region: '{{ region }}' },
        },
        defaults: { env: '{{ defaultEnv }}' },
        ignore: ['{{ ignoredKey }}'],
      },
    };

    const result = await runWithVars(
      assertion,
      {
        prefix: 'compose',
        expectedTone: 'friendly',
        firstDoc: 'doc_1',
        region: 'us-east',
        defaultEnv: 'prod',
        ignoredKey: 'request_id',
      },
      customTrace,
    );
    expect(result).toMatchObject(verdict(true, 'Ignored argument(s): request_id'));
    expect(result.reason).toContain('Ignored default argument(s): env');
  });

  it('renders {{ var }} in object-valued trajectory:tool-used', async () => {
    const assertion: Assertion = {
      type: 'trajectory:tool-used',
      value: { name: '{{ tool }}', min: 1, max: 1 },
    };

    expect(await runWithVars(assertion, { tool: 'search_orders' })).toMatchObject(
      verdict(true, 'tool:search_orders'),
    );
    expect(await runWithVars(assertion, { tool: 'missing_tool' })).toMatchObject(
      verdict(false, 'Matched tool "missing_tool" 0 time(s)'),
    );
  });

  it('renders {{ var }} in trajectory:tool-sequence objects and object arrays', async () => {
    const objectSequence: Assertion = {
      type: 'trajectory:tool-sequence',
      value: {
        mode: 'exact',
        steps: ['{{ first }}', { name: '{{ second }}' }, 'compose_reply'],
      },
    };
    expect(
      await runWithVars(objectSequence, { first: 'search_orders', second: 'search_inventory' }),
    ).toMatchObject(verdict(true, 'Observed exact tool sequence'));

    const arrayOfObjects: Assertion = {
      type: 'trajectory:tool-sequence',
      value: [{ name: '{{ first }}' }, 'compose_reply'],
    };
    expect(await runWithVars(arrayOfObjects, { first: 'search_orders' })).toMatchObject(
      verdict(true, 'Observed tool sequence in order'),
    );
  });

  it('renders {{ var }} in object-valued trajectory:step-count', async () => {
    const assertion: Assertion = {
      type: 'trajectory:step-count',
      value: { type: 'command', pattern: '{{ cmd }}', min: 1, max: 1 },
    };

    expect(await runWithVars(assertion, { cmd: 'ls*' })).toMatchObject(
      verdict(true, 'command:ls -la'),
    );
  });

  it('does not double-render string elements in array values', async () => {
    const customTrace = createTrace([toolSpan('{{ inner }}'), toolSpan('compose_reply')]);
    const assertion: Assertion = {
      type: 'trajectory:tool-sequence',
      value: ['{{ first }}', { name: '{{ second }}' }],
    };

    const result = await runWithVars(
      assertion,
      { first: '{{ inner }}', inner: 'wrong_tool', second: 'compose_reply' },
      customTrace,
    );
    expect(result).toMatchObject(verdict(true, 'tool:{{ inner }}, tool:compose_reply'));
  });

  it('skips template rendering for script-returned objects (valueFromScript)', () => {
    const customTrace = createTrace([toolSpan('search_orders', '{"order_id":"{{ order_id }}"}')]);
    const scriptValue = { name: 'search_orders', args: { order_id: '{{ order_id }}' } };
    const result = handleTrajectoryToolArgsMatch({
      assertion: { type: 'trajectory:tool-args-match', value: 'file://check.js' },
      baseType: 'trajectory:tool-args-match',
      assertionValueContext: {
        prompt: undefined,
        vars: { order_id: '123' },
        test: {},
        logProbs: undefined,
        provider: undefined,
        providerResponse: { output: '' },
        trace: customTrace,
      },
      inverse: false,
      output: '',
      outputString: '',
      providerResponse: { output: '' },
      renderedValue: scriptValue,
      test: {},
      valueFromScript: scriptValue,
    });
    expect(result).toMatchObject(verdict(true, '"order_id":"{{ order_id }}"'));
  });

  it('respects PROMPTFOO_DISABLE_TEMPLATING', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', 'true');
    const customTrace = createTrace([toolSpan('search_orders', '{"order_id":"{{ order_id }}"}')]);
    const assertion: Assertion = {
      type: 'trajectory:tool-args-match',
      value: { name: 'search_orders', args: { order_id: '{{ order_id }}' } },
    };
    const result = await runWithVars(assertion, { order_id: '123' }, customTrace);
    expect(result).toMatchObject(verdict(true, '"order_id":"{{ order_id }}"'));
  });

  it('redacts templated env secrets and credential keys from mismatch reasons', async () => {
    vi.stubEnv('SERVICE_TOKEN', 'super-secret-token-value');
    const customTrace = createTrace([
      toolSpan(
        'search_orders',
        JSON.stringify({ api_key: 'other-secret-value', custom_header: 'other' }),
      ),
    ]);
    const assertion: Assertion = {
      type: 'trajectory:tool-args-match',
      value: {
        name: 'search_orders',
        args: {
          api_key: '{{ env.SERVICE_TOKEN }}',
          custom_header: '{{ env.SERVICE_TOKEN }}',
        },
      },
    };
    const result = await runWithVars(assertion, {}, customTrace);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).not.toContain('super-secret-token-value');
    expect(result.reason).not.toContain('other-secret-value');
    expect(result.reason).toContain('[REDACTED]');
  });

  it('matches real rendered env secrets while redacting them from pass reasons', async () => {
    vi.stubEnv('SERVICE_TOKEN', 'super-secret-token-value');
    const customTrace = createTrace([
      toolSpan('search_orders', JSON.stringify({ api_key: 'super-secret-token-value' })),
    ]);
    const assertion: Assertion = {
      type: 'trajectory:tool-args-match',
      value: {
        name: 'search_orders',
        args: { api_key: '{{ env.SERVICE_TOKEN }}' },
      },
    };
    const result = await runWithVars(assertion, {}, customTrace);
    expect(result).toMatchObject({ pass: true, score: 1 });
    expect(result.reason).not.toContain('super-secret-token-value');
    expect(result.reason).toContain('[REDACTED]');
  });

  it('redacts sensitive credential keys populated from vars in mismatch reasons', async () => {
    const customTrace = createTrace([
      toolSpan('search_orders', JSON.stringify({ api_key: 'wrong' })),
    ]);
    const assertion: Assertion = {
      type: 'trajectory:tool-args-match',
      value: {
        name: 'search_orders',
        args: { api_key: '{{ apiKey }}' },
      },
    };
    const result = await runWithVars(assertion, { apiKey: 'vars-secret-value' }, customTrace);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).not.toContain('vars-secret-value');
    expect(result.reason).toContain('[REDACTED]');
  });
});
