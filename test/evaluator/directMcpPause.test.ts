import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import * as evaluatorHelpers from '../../src/evaluatorHelpers';
import Eval from '../../src/models/eval';
import { MCPProvider } from '../../src/providers/mcp';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import * as mcpExtraction from '../../src/redteam/extraction/util';
import { maybeWrapMcpProviderForRedteam } from '../../src/redteam/mcpTargetProvider';
import telemetry from '../../src/telemetry';
import {
  type ApiProvider,
  type ProviderResponse,
  ResultFailureReason,
  type TestSuite,
} from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { AfterEachExtensionHookContext } from '../../src/evaluatorHelpers';

const sdk = vi.hoisted(() => ({
  connect: vi.fn(),
  listTools: vi.fn(),
  callTool: vi.fn(),
  close: vi.fn(),
  closeTransport: vi.fn(),
}));

// Exercise the actual MCP client, direct adapter, evaluator and persistence.
// Only the external SDK connection and server responses are controlled here.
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

const payload = { tool: 'write_record', args: { value: 'stored-1', apiKey: 'fixture-secret' } };

function toolResult(value: string) {
  return { content: [{ type: 'text', text: value }], structuredContent: { stored: value } };
}

describeCancellationEvaluator('Direct MCP pause accounting', () => {
  let targets: MCPProvider[];

  beforeEach(() => {
    disableCache();
    targets = [];
    sdk.connect.mockReset().mockResolvedValue(undefined);
    sdk.close.mockReset().mockResolvedValue(undefined);
    sdk.closeTransport.mockReset().mockResolvedValue(undefined);
    sdk.listTools.mockReset().mockResolvedValue({
      tools: [{ name: 'write_record', inputSchema: { type: 'object' } }],
    });
    sdk.callTool
      .mockReset()
      .mockImplementation(async ({ arguments: args }) => toolResult(args.value));
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected HTTP request'));
  });

  afterEach(async () => {
    await Promise.all(targets.map((target) => target.cleanup()));
    vi.restoreAllMocks();
    enableCache();
  });

  function targetWithMcp(transformResponse?: () => ProviderResponse | Promise<ProviderResponse>) {
    const target = new MCPProvider({
      config: {
        enabled: true,
        server: { command: 'fixture-mcp' },
        defaultArgs: { region: 'eu' },
        ...(transformResponse && { transformResponse }),
      },
    });
    targets.push(target);
    return target;
  }

  function suiteFor(target: ApiProvider, simulated = true): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('Direct MCP pause fixture')],
      ...(simulated && {
        defaultTest: {
          provider: new SimulatedUser({
            config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'write record' }] },
          }),
        },
      }),
      tests: [{ vars: { prompt: JSON.stringify(payload) } }],
    };
  }

  async function expectRetained(record: Eval, suite: TestSuite) {
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: JSON.stringify(toolResult('stored-1').content),
        raw: toolResult('stored-1'),
        metadata: {
          toolName: 'write_record',
          toolArgs: { region: 'eu', value: 'stored-1', apiKey: '[REDACTED]' },
          originalPayload: { ...payload, args: { value: 'stored-1', apiKey: '[REDACTED]' } },
          interruptedStrategy: true,
        },
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    const restored = await Eval.findById(record.id);
    expect(restored).toBeDefined();
    expect(await restored!.getResults()).toEqual(rows);
    cliState.resume = true;
    await evaluate(suite, restored!, { maxConcurrency: 1 });
    expect(await restored!.getResults()).toEqual(rows);
    expect(sdk.callTool).toHaveBeenCalledOnce();
    return rows;
  }

  it('retains a fulfilled MCP tool error racing with pause without replay', async () => {
    const controller = new AbortController();
    const result = {
      content: [{ type: 'text', text: 'The tool completed with a domain error' }],
      isError: true,
    };
    sdk.callTool.mockImplementation(async () => {
      controller.abort(new Error('Pause as the tool error result is delivered'));
      return result;
    });
    const suite = suiteFor(targetWithMcp());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: JSON.stringify(result.content),
        raw: result,
        metadata: { toolName: 'write_record', interruptedStrategy: true },
      },
    });
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response).toMatchObject({
      output: JSON.stringify(result.content),
      raw: result,
    });
    // A fulfilled tool-level error is visible output, not a rejected transport call.
    expect(snapshots[0].response.error).toBeUndefined();
    expect(snapshots[0].response.cost).toBeUndefined();
    const restored = await Eval.findById(record.id);
    expect(restored).toBeDefined();
    expect(await restored!.getResults()).toEqual(rows);
    cliState.resume = true;
    await evaluate(suite, restored!, { maxConcurrency: 1 });
    expect(await restored!.getResults()).toEqual(rows);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'retains an SDK fulfillment racing with pause without replay (simulated: %s)',
    async (simulated) => {
      const controller = new AbortController();
      const writes: string[] = [];
      sdk.callTool.mockImplementation(async ({ arguments: args }) => {
        writes.push(args.value);
        controller.abort(new Error('pause as the write completes'));
        return toolResult(args.value);
      });
      const suite = suiteFor(targetWithMcp(), simulated);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      await expectRetained(record, suite);
      expect(writes).toEqual(['stored-1']);
    },
  );

  it.each(['pluginId', 'strategyId'] as const)(
    'retains a completed write through the redteam wrapper selected by %s',
    async (metadataKey) => {
      const materialize = vi
        .spyOn(mcpExtraction, 'materializeMcpToolCallRemote')
        .mockResolvedValue({ prompt: JSON.stringify(payload) });
      const controller = new AbortController();
      sdk.callTool.mockImplementation(async ({ arguments: args }) => {
        controller.abort(new Error('pause as the wrapped write completes'));
        return toolResult(args.value);
      });
      const suite = suiteFor(targetWithMcp());
      suite.tests = [
        { vars: { prompt: JSON.stringify(payload) }, metadata: { [metadataKey]: 'custom' } },
      ];
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      await expectRetained(record, suite);
      expect(materialize).toHaveBeenCalledOnce();
    },
  );

  it.each(
    [false, true].flatMap((simulated) => [false, true].map((cached) => ({ simulated, cached }))),
  )(
    'retains completed materialization usage with a paused MCP write (simulated: $simulated, cached: $cached)',
    async ({ simulated, cached }) => {
      const materialize = vi
        .spyOn(mcpExtraction, 'materializeMcpToolCallRemote')
        .mockResolvedValue({
          prompt: JSON.stringify(payload),
          cached,
          tokenUsage: { total: 7, prompt: 4, completion: 3, numRequests: 1 },
        });
      const controller = new AbortController();
      sdk.callTool.mockImplementation(async ({ arguments: args }) => {
        controller.abort(new Error('pause after materialization and the wrapped write'));
        return toolResult(args.value);
      });
      const suite = suiteFor(targetWithMcp(), simulated);
      suite.tests = [{ vars: { prompt: 'write the record' }, metadata: { pluginId: 'custom' } }];
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await expectRetained(record, suite);
      const usage = rows[0].response?.tokenUsage;
      expect(usage).toMatchObject({
        total: 0,
        numRequests: 1,
        attacker: { total: 7, prompt: 4, completion: 3, cached: cached ? 7 : 0, numRequests: 1 },
      });
      expect(usage?.incurredTokenUsage ?? usage).toMatchObject({
        total: 0,
        numRequests: 1,
        attacker: {
          total: cached ? 0 : 7,
          prompt: cached ? 0 : 4,
          completion: cached ? 0 : 3,
          numRequests: cached ? 0 : 1,
        },
      });
      expect(materialize).toHaveBeenCalledOnce();
    },
  );

  it.each([0, 2])(
    'accounts materialization once when a wrapped transform finishes after %s nextTicks',
    async (depth) => {
      const materialize = vi
        .spyOn(mcpExtraction, 'materializeMcpToolCallRemote')
        .mockResolvedValue({
          prompt: JSON.stringify(payload),
          tokenUsage: { total: 7, prompt: 4, completion: 3, numRequests: 1 },
        });
      const controller = new AbortController();
      const transformed = {
        output: 'transformed write',
        cost: 0.25,
        tokenUsage: { total: 5, numRequests: 1 },
      };
      const target = targetWithMcp(() => {
        controller.abort(new Error('pause as the wrapped transform completes'));
        if (depth === 0) {
          return transformed;
        }
        return new Promise<ProviderResponse>((resolve) => {
          process.nextTick(() => process.nextTick(() => resolve(transformed)));
        });
      });
      Object.assign(target, { delay: 10000 });
      const suite = suiteFor(target);
      suite.tests = [{ vars: { prompt: 'write the record' }, metadata: { strategyId: 'custom' } }];
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        output: 'transformed write',
        cost: 0.25,
        incurredCost: 0.25,
        tokenUsage: {
          total: 5,
          numRequests: 1,
          attacker: { total: 7, numRequests: 1 },
        },
        metadata: { interruptedStrategy: true },
      });
      const usage = rows[0].response?.tokenUsage;
      expect(usage?.incurredTokenUsage ?? usage).toMatchObject({
        total: 5,
        numRequests: 1,
        attacker: { total: 7, numRequests: 1 },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      const restored = await Eval.findById(record.id);
      expect(restored).toBeDefined();
      cliState.resume = true;
      await evaluate(suite, restored!, { maxConcurrency: 1 });
      expect(await restored!.getResults()).toEqual(rows);
      expect(sdk.callTool).toHaveBeenCalledOnce();
      expect(materialize).toHaveBeenCalledOnce();
    },
  );

  it('keeps materialization usage in a closed collector while a wrapped transform finishes late', async () => {
    vi.spyOn(mcpExtraction, 'materializeMcpToolCallRemote').mockResolvedValue({
      prompt: JSON.stringify(payload),
      tokenUsage: { total: 7, numRequests: 1 },
    });
    const controller = new AbortController();
    const transforming = createDeferred<void>();
    const release = createDeferred<ProviderResponse>();
    const suite = suiteFor(
      targetWithMcp(() => {
        transforming.resolve();
        return release.promise;
      }),
    );
    suite.tests = [{ vars: { prompt: 'write the record' }, metadata: { pluginId: 'custom' } }];
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await transforming.promise;
    try {
      controller.abort(new Error('pause the wrapped response transform'));
      await pending;
      const rows = await expectRetained(record, suite);
      expect(rows[0].response?.tokenUsage).toMatchObject({
        numRequests: 1,
        attacker: { total: 7, numRequests: 1 },
      });
      release.resolve({ output: 'late wrapped transform', cost: 0.25, tokenUsage: { total: 5 } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toEqual(rows);
    } finally {
      release.resolve({ output: 'late wrapped transform' });
      await pending;
    }
  });

  it('keeps fresh materialization separate from a cached target response on pause', async () => {
    vi.spyOn(mcpExtraction, 'materializeMcpToolCallRemote').mockResolvedValue({
      prompt: JSON.stringify(payload),
      tokenUsage: { total: 7, numRequests: 1 },
    });
    const controller = new AbortController();
    const suite = suiteFor(
      targetWithMcp(() => {
        controller.abort(new Error('pause as the cached transform completes'));
        return {
          output: 'cached target',
          cached: true,
          cost: 0.25,
          tokenUsage: { total: 5, numRequests: 1 },
        };
      }),
    );
    suite.tests = [{ vars: { prompt: 'write the record' }, metadata: { pluginId: 'custom' } }];
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject({
      output: 'cached target',
      cached: true,
      cost: 0.25,
      incurredCost: 0,
      tokenUsage: {
        total: 5,
        cached: 5,
        numRequests: 1,
        attacker: { total: 7, numRequests: 1 },
        incurredTokenUsage: { total: 0, numRequests: 0, attacker: { total: 7, numRequests: 1 } },
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it('does not promote completed materialization or an auxiliary wrapped write to target work', async () => {
    const materialize = vi.spyOn(mcpExtraction, 'materializeMcpToolCallRemote').mockResolvedValue({
      prompt: JSON.stringify(payload),
      tokenUsage: { total: 7, numRequests: 1 },
    });
    const controller = new AbortController();
    sdk.callTool.mockImplementation(async () => {
      controller.abort(new Error('pause the auxiliary wrapped call'));
      return toolResult('stored-1');
    });
    const target = targetWithMcp();
    const wrapped = maybeWrapMcpProviderForRedteam(target, { metadata: { pluginId: 'custom' } });
    const suite = suiteFor(target, false);
    suite.defaultTest = {
      provider: {
        id: () => 'auxiliary-wrapped-mcp-operation',
        callApi: (prompt, context, options) => wrapped.callApi(prompt, context, options),
      },
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(materialize).toHaveBeenCalledOnce();
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it('leaves an unfinished materialized target resumable and ignores its late fulfillment', async () => {
    const materialize = vi.spyOn(mcpExtraction, 'materializeMcpToolCallRemote').mockResolvedValue({
      prompt: JSON.stringify(payload),
      tokenUsage: { total: 7, numRequests: 1 },
    });
    const controller = new AbortController();
    const started = createDeferred<void>();
    const release = createDeferred<ReturnType<typeof toolResult>>();
    sdk.callTool.mockImplementationOnce(() => {
      started.resolve();
      return release.promise;
    });
    const suite = suiteFor(targetWithMcp());
    suite.tests = [{ vars: { prompt: 'write the record' }, metadata: { pluginId: 'custom' } }];
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await started.promise;
    try {
      controller.abort(new Error('pause the unfinished materialized target'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      release.resolve(toolResult('late result'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toHaveLength(0);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: true,
        response: { tokenUsage: { numRequests: 1, attacker: { total: 7, numRequests: 1 } } },
      });
      expect(sdk.callTool).toHaveBeenCalledTimes(2);
      expect(materialize).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve(toolResult('late result'));
      await pending;
    }
  });

  it('retains the completed tool while its asynchronous response transform is paused', async () => {
    const controller = new AbortController();
    const transforming = createDeferred<void>();
    const release = createDeferred<ProviderResponse>();
    const suite = suiteFor(
      targetWithMcp(() => {
        transforming.resolve();
        return release.promise;
      }),
    );
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    await transforming.promise;
    try {
      controller.abort(new Error('pause while transforming the completed write'));
      await pending;
      const rows = await expectRetained(record, suite);
      release.resolve({ output: 'late transformed output' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toEqual(rows);
      expect(sdk.callTool).toHaveBeenCalledOnce();
    } finally {
      release.resolve({ output: 'late transformed output' });
      await pending;
    }
  });

  it('preserves a same-turn completed transform and its accounting exactly once', async () => {
    const controller = new AbortController();
    const suite = suiteFor(
      targetWithMcp(() => {
        controller.abort(new Error('pause as the transform finishes'));
        return {
          output: 'transformed write',
          cost: 0.25,
          tokenUsage: { total: 5, numRequests: 1 },
        };
      }),
      false,
    );
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject({
      output: 'transformed write',
      cost: 0.25,
      tokenUsage: { total: 5, numRequests: 1 },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it('closes target collection before a late transform completes in an extension hook', async () => {
    const controller = new AbortController();
    const transforming = createDeferred<void>();
    const release = createDeferred<ProviderResponse>();
    let before: string | undefined;
    let after: string | undefined;
    vi.spyOn(evaluatorHelpers, 'runExtensionHook').mockImplementation(
      async (_extensions, hook, context) => {
        if (hook === 'afterEach') {
          const { result } = context as AfterEachExtensionHookContext;
          const snapshots = result.response?.metadata?.completedTargetResponses;
          before = JSON.stringify(snapshots);
          release.resolve({ output: 'late transformed write', cost: 0.25 });
          await new Promise<void>((resolve) => setImmediate(resolve));
          after = JSON.stringify(snapshots);
        }
        return context;
      },
    );
    const suite = suiteFor(
      targetWithMcp(() => {
        transforming.resolve();
        return release.promise;
      }),
    );
    suite.extensions = ['fixture:afterEach'];
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    await transforming.promise;
    try {
      controller.abort(new Error('pause before the response transform finishes'));
      await pending;
      expect(before).toBeDefined();
      expect(after).toBe(before);
      await expectRetained(record, suite);
    } finally {
      release.resolve({ output: 'late transformed write', cost: 0.25 });
      await pending;
    }
  });

  it('keeps unfinished work resumable and ignores its late SDK result', async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    const release = createDeferred<ReturnType<typeof toolResult>>();
    sdk.callTool.mockImplementationOnce(() => {
      started.resolve();
      return release.promise;
    });
    const suite = suiteFor(targetWithMcp());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    await started.promise;
    try {
      controller.abort(new Error('pause the unfinished request'));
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
    } finally {
      controller.abort();
      release.resolve(toolResult('late result'));
      await pending;
    }
  });

  it.each([1, 2])(
    'replaces a published raw tool with a transform completed after %s nextTicks',
    async (depth) => {
      const controller = new AbortController();
      const transformed = {
        output: 'transformed write',
        cost: 0.25,
        tokenUsage: { total: 5, numRequests: 1 },
      };
      const target = targetWithMcp(
        () =>
          new Promise<ProviderResponse>((resolve) => {
            controller.abort(new Error('pause while the transform is completing'));
            const finish = (remaining: number) => {
              process.nextTick(() => {
                if (remaining > 1) {
                  finish(remaining - 1);
                } else {
                  resolve(transformed);
                }
              });
            };
            finish(depth);
          }),
      );
      // Cancellation rejects this delay after sendMessageToAgent has already
      // published its raw snapshot, so no successful simulation aggregate follows.
      Object.assign(target, { delay: 10000 });
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        ...transformed,
        incurredCost: 0.25,
        metadata: { interruptedStrategy: true },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      const restored = await Eval.findById(record.id);
      expect(restored).toBeDefined();
      cliState.resume = true;
      await evaluate(suite, restored!, { maxConcurrency: 1 });
      expect(await restored!.getResults()).toEqual(rows);
      expect(sdk.callTool).toHaveBeenCalledOnce();
    },
  );

  it('does not record the same adapter used for an auxiliary call as a target', async () => {
    const controller = new AbortController();
    sdk.callTool.mockImplementation(async () => {
      controller.abort(new Error('pause auxiliary completion'));
      return toolResult('stored-1');
    });
    const target = targetWithMcp();
    const suite = suiteFor(target, false);
    suite.defaultTest = {
      provider: {
        id: () => 'auxiliary-mcp-operation',
        callApi: (prompt, context, options) => target.callApi(prompt, context, options),
      },
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it('preserves standalone cancellation after a fulfilled SDK call', async () => {
    const controller = new AbortController();
    const reason = new Error('standalone call stopped');
    sdk.callTool.mockImplementation(async () => {
      controller.abort(reason);
      return toolResult('stored-1');
    });
    await expect(
      targetWithMcp().callApi(JSON.stringify(payload), undefined, {
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it('preserves independent transport failures without reporting a completed write', async () => {
    sdk.callTool.mockRejectedValue(new Error('independent MCP failure'));
    const suite = suiteFor(targetWithMcp(), false);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response?.error).toBe('MCP tool error: independent MCP failure');
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'preserves an independent transform rejection (concurrent cancellation: %s)',
    async (cancelled) => {
      const controller = new AbortController();
      const failure = new Error('independent transform failure');
      const target = targetWithMcp(() => {
        if (cancelled) {
          controller.abort(new Error('concurrent caller stop'));
        }
        throw failure;
      });
      await expect(
        target.callApi(JSON.stringify(payload), undefined, { abortSignal: controller.signal }),
      ).rejects.toBe(failure);
      expect(sdk.callTool).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'keeps ordinary completion unchanged (simulated: %s)',
    async (simulated) => {
      const transform = vi.fn(() => ({ output: 'transformed write' }));
      const suite = suiteFor(targetWithMcp(transform), simulated);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('transformed write');
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(transform).toHaveBeenCalledOnce();
      expect(sdk.callTool).toHaveBeenCalledOnce();
    },
  );
});
