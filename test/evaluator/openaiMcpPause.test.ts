import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { type ApiProvider, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

const sdk = vi.hoisted(() => ({
  connect: vi.fn().mockResolvedValue(undefined),
  listTools: vi.fn(),
  callTool: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  closeTransport: vi.fn().mockResolvedValue(undefined),
}));

// Keep promptfoo's MCP client, OpenAI provider and evaluator real. Only the
// external MCP SDK connection and the model's HTTP endpoint are fixtures.
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = sdk.connect;
    listTools = sdk.listTools;
    callTool = sdk.callTool;
    close = sdk.close;
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    close = sdk.closeTransport;
  },
}));

const nativeFetch = globalThis.fetch;
const inputSchema = { type: 'object', properties: { value: { type: 'string' } } };

function toolCall(name: string, value: string) {
  return {
    id: `call-${value}`,
    type: 'function',
    function: { name, arguments: JSON.stringify({ value }) },
  };
}

function toolResult(text: string) {
  return { content: [{ type: 'text', text }] };
}

function completedOutput(value: string) {
  return `MCP Tool Result (write_record): ${JSON.stringify(toolResult(value).content)}`;
}

describeCancellationEvaluator('OpenAI MCP pause accounting', () => {
  let server: Server;
  let url: string;
  let requests: number;
  let calls: ReturnType<typeof toolCall>[];
  let targets: OpenAiChatCompletionProvider[];

  beforeEach(async () => {
    disableCache();
    requests = 0;
    targets = [];
    calls = [toolCall('write_record', 'stored-1'), toolCall('check_record', 'checked')];
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    sdk.listTools.mockResolvedValue({
      tools: ['write_record', 'check_record'].map((name) => ({ name, inputSchema })),
    });
    sdk.callTool
      .mockReset()
      .mockImplementation(async ({ arguments: args }) => toolResult(args.value));
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        requests++;
        expect(request.url).toBe('/v1/chat/completions');
        expect(JSON.parse(body).tools[0].function.name).toBe('write_record');
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-mcp-fixture',
            object: 'chat.completion',
            model: 'gpt-4o-mini',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: { role: 'assistant', content: null, tool_calls: calls },
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
          }),
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a loopback OpenAI address');
    }
    url = `http://127.0.0.1:${address.port}`;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      if (new URL(requestUrl).origin !== url) {
        throw new Error(`Unexpected non-fixture HTTP request: ${requestUrl}`);
      }
      return nativeFetch(input, options);
    });
  });

  afterEach(async () => {
    await Promise.all(targets.map((target) => target.cleanup()));
    vi.restoreAllMocks();
    enableCache();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  function targetWithMcp() {
    const target = new OpenAiChatCompletionProvider('gpt-4o-mini', {
      config: {
        apiBaseUrl: `${url}/v1`,
        apiKey: 'fixture-key',
        cost: 0.05,
        mcp: { enabled: true, server: { command: 'fixture-mcp' } },
        tools: [{ type: 'function', function: { name: 'local_note', parameters: inputSchema } }],
        functionToolCallbacks: { local_note: async () => 'local note completed' },
      },
    });
    targets.push(target);
    return target;
  }

  function suiteFor(
    target: ApiProvider,
    provider: ApiProvider = new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'seeded question' }] },
    }),
  ): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('OpenAI MCP pause fixture')],
      defaultTest: { provider },
      tests: [{}],
    };
  }

  it.each([
    { completedCalls: 1, regularPrefix: false, abortAtCompletion: false },
    { completedCalls: 2, regularPrefix: false, abortAtCompletion: false },
    { completedCalls: 1, regularPrefix: true, abortAtCompletion: false },
    { completedCalls: 1, regularPrefix: false, abortAtCompletion: true },
  ])(
    'persists completed MCP work without replay (completed: $completedCalls, callback prefix: $regularPrefix, same-turn pause: $abortAtCompletion)',
    async ({ completedCalls, regularPrefix, abortAtCompletion }) => {
      const controller = new AbortController();
      const reason = new Error('pause after completed MCP work');
      const pendingResult = createDeferred<ReturnType<typeof toolResult>>();
      const values = Array.from({ length: completedCalls }, (_, index) => `stored-${index + 1}`);
      const writes: string[] = [];
      calls = [
        ...(regularPrefix ? [toolCall('local_note', 'note')] : []),
        ...values.map((value) => toolCall('write_record', value)),
        ...(abortAtCompletion ? [] : [toolCall('check_record', 'checked')]),
      ];
      sdk.callTool.mockImplementation(async ({ name, arguments: args }) => {
        if (name === 'check_record') {
          controller.abort(reason);
          return pendingResult.promise;
        }
        writes.push(args.value);
        if (abortAtCompletion) {
          controller.abort(reason);
        }
        return toolResult(args.value);
      });
      const suite = suiteFor(targetWithMcp());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      try {
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        expect(writes).toEqual(values);
        expect(requests).toBe(1);
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          cost: 0.25,
          response: {
            output: [
              ...(regularPrefix ? ['local note completed'] : []),
              ...values.map(completedOutput),
            ].join('\n'),
            cost: 0.25,
            incurredCost: 0.25,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
            metadata: {
              interruptedStrategy: true,
              toolCalls: values.map((value) => ({
                id: `call-${value}`,
                name: 'write_record',
                input: { value },
                output: JSON.stringify(toolResult(value).content),
                is_error: false,
              })),
            },
          },
        });
        expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
        pendingResult.resolve(toolResult('late unchecked result'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        const restored = await Eval.findById(record.id);
        expect(restored).toBeDefined();
        expect(await restored!.getResults()).toEqual(rows);
        cliState.resume = true;
        await evaluate(suite, restored!, { maxConcurrency: 1 });
        expect(await restored!.getResults()).toEqual(rows);
        expect(writes).toEqual(values);
        expect(sdk.callTool).toHaveBeenCalledTimes(completedCalls + (abortAtCompletion ? 0 : 1));
        expect(requests).toBe(1);
      } finally {
        pendingResult.resolve(toolResult('late unchecked result'));
      }
    },
  );

  it('keeps an unfinished first MCP call resumable and ignores its late completion', async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    const release = createDeferred<ReturnType<typeof toolResult>>();
    calls = [toolCall('write_record', 'stored-1')];
    sdk.callTool.mockImplementationOnce(() => {
      started.resolve();
      return release.promise;
    });
    const suite = suiteFor(targetWithMcp());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await started.promise;
    try {
      controller.abort(new Error('pause unfinished MCP call'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      release.resolve(toolResult('late result'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toHaveLength(0);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('stored-1');
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(sdk.callTool).toHaveBeenCalledTimes(2);
      expect(requests).toBe(2);
    } finally {
      controller.abort();
      release.resolve(toolResult('late result'));
      await pending;
    }
  });

  it('preserves an independent MCP error alongside a simultaneous pause', async () => {
    const controller = new AbortController();
    sdk.callTool.mockImplementation(({ name, arguments: args }) => {
      if (name === 'check_record') {
        controller.abort(new Error('simultaneous pause'));
        throw new Error('independent MCP failure');
      }
      return Promise.resolve(toolResult(args.value));
    });
    const suite = suiteFor(targetWithMcp());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(false);
    expect(rows[0].response?.error).toContain('independent MCP failure');
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(sdk.callTool).toHaveBeenCalledTimes(2);
    expect(requests).toBe(1);
  });

  it('does not record an auxiliary MCP operation as target work', async () => {
    const controller = new AbortController();
    calls = [toolCall('write_record', 'stored-1')];
    sdk.callTool.mockImplementation(async () => {
      controller.abort(new Error('pause auxiliary MCP completion'));
      return toolResult('stored-1');
    });
    const target = targetWithMcp();
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-mcp-operation',
      callApi: (prompt, context, options) => target.callApi(prompt, context, options),
    };
    const suite = suiteFor(target, auxiliary);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(sdk.callTool).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });

  it('keeps standalone caller cancellation observable after a same-turn MCP completion', async () => {
    const controller = new AbortController();
    const reason = new Error('standalone caller stopped');
    calls = [toolCall('write_record', 'stored-1')];
    sdk.callTool.mockImplementation(async () => {
      controller.abort(reason);
      return toolResult('stored-1');
    });
    await expect(
      targetWithMcp().callApi('fixture', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(sdk.callTool).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });

  it('keeps ordinary MCP completion and model accounting unchanged', async () => {
    const suite = suiteFor(targetWithMcp());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(true);
    expect(rows[0].response?.output).toContain('stored-1');
    expect(rows[0].response?.output).toContain('checked');
    expect(rows[0].response?.cost).toBeUndefined();
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(sdk.callTool).toHaveBeenCalledTimes(2);
    expect(requests).toBe(1);
  });
});
