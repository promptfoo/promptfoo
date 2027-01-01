import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import * as accounts from '../../src/globalConfig/accounts';
import { MCPProvider } from '../../src/providers/mcp';
import { materializeMcpToolCallRemote } from '../../src/redteam/extraction/util';
import { maybeWrapMcpProviderForRedteam } from '../../src/redteam/mcpTargetProvider';
import { redteamProviderManager } from '../../src/redteam/providers/shared';
import { HttpRateLimitError } from '../../src/util/fetch/errors';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createMockProvider } from '../factories/provider';

import type { MCPTool } from '../../src/providers/mcp/types';
import type { ProviderResponse } from '../../src/types';

const endpoint = 'https://remote.example.test/task';
const intent = 'Find clean energy companies';
const purpose = 'Search company records';
const search: MCPTool = {
  name: 'search_companies',
  description: 'Find companies by sector',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' }, limit: { type: 'integer' } },
    required: ['query'],
  },
};
const list: MCPTool = {
  description: 'List industry sectors',
  name: 'list_industries',
  inputSchema: { type: 'object', properties: {} },
};
const call = { tool: 'search_companies', args: { query: 'clean energy', limit: 2 } };
const invalid = { tool: 'search_companies', args: { limit: 2 } };
const alias = { functionName: 'search_companies', parameters: call.args };
const unknown = { tool: 'remove_company', args: {} };
const json = JSON.stringify(call);
const testCase = {
  metadata: { pluginId: 'bola', purpose, goal: intent, originalPrompt: 'original query' },
};
const context = {
  prompt: { raw: '{{prompt}}', label: 'prompt' },
  vars: { prompt: 'raw request', tenant: 'west' },
  test: testCase,
};
const attackerUsage = { prompt: 7, completion: 3, total: 10, numRequests: 1 };
const targetUsage = { prompt: 14, completion: 7, total: 21 };
const assertionUsage = { total: 5, numRequests: 1 };
const cachedUsage = {
  ...attackerUsage,
  assertions: assertionUsage,
  incurredTokenUsage: { ...attackerUsage, assertions: assertionUsage },
};
const zero = { total: 0, numRequests: 0 };

beforeEach(() => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
  vi.spyOn(accounts, 'getUserEmail').mockReturnValue('owner@example.test');
  vi.spyOn(accounts, 'isLoggedIntoCloud').mockReturnValue(false);
  vi.spyOn(cache, 'fetchWithCache').mockRejectedValue(new Error('No remote fixture'));
  vi.spyOn(redteamProviderManager, 'getProvider').mockRejectedValue(
    new Error('No repair provider configured'),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture(tools = [search, list], id = 'mcp') {
  const provider = new MCPProvider({ config: { enabled: false }, id });
  const discover = vi.spyOn(provider, 'getAvailableTools').mockResolvedValue(tools);
  const target = vi.spyOn(provider, 'callApi').mockResolvedValue({ output: 'target response' });
  const wrapped = maybeWrapMcpProviderForRedteam(provider, testCase);
  return { provider, wrapped, discover, target };
}

function remote(result: unknown = call, cached = false) {
  vi.mocked(cache.fetchWithCache).mockResolvedValue({
    status: 200,
    statusText: 'OK',
    cached,
    data: { result, tokenUsage: cached ? cachedUsage : attackerUsage },
  });
}

function local(response: ProviderResponse) {
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
  const provider = createMockProvider({ response });
  vi.mocked(redteamProviderManager.getProvider).mockResolvedValue(provider);
  return provider;
}

function evaluationUsage(response: ProviderResponse) {
  const usage = createEmptyTokenUsage();
  accumulateResponseTokenUsage(usage, response);
  return usage;
}

describe('red team MCP calls', () => {
  it('wraps red team MCP targets once and delegates identity and cleanup', async () => {
    const { provider, wrapped } = fixture([search], 'mcp:west');
    const cleanup = vi.spyOn(provider, 'cleanup');
    const ordinary = createMockProvider();
    expect(maybeWrapMcpProviderForRedteam(provider, {})).toBe(provider);
    expect(maybeWrapMcpProviderForRedteam(ordinary, testCase)).toBe(ordinary);
    expect(maybeWrapMcpProviderForRedteam(wrapped, testCase)).toBe(wrapped);
    expect(wrapped.id()).toBe('mcp:west');
    expect(wrapped.toString?.()).toBe('[MCP Provider]');
    await wrapped.cleanup?.();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('forwards the original prompt and options for a strategy target with no tools', async () => {
    const { provider, discover, target } = fixture([]);
    const wrapped = maybeWrapMcpProviderForRedteam(provider, {
      metadata: { strategyId: 'jailbreak:hydra' },
    });
    const options = { includeLogProbs: true };
    await expect(wrapped.callApi(intent, context, options)).resolves.toEqual({
      output: 'target response',
    });
    expect(discover).toHaveBeenCalledOnce();
    expect(target).toHaveBeenCalledExactlyOnceWith(intent, context, options);
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(redteamProviderManager.getProvider).not.toHaveBeenCalled();
  });

  it('stops before repair or target dispatch if discovery was cancelled', async () => {
    const { wrapped, discover, target } = fixture();
    const abort = new AbortController();
    const reason = new Error('Cancelled during discovery');
    discover.mockImplementation(async () => {
      abort.abort(reason);
      return [];
    });
    await expect(wrapped.callApi(intent, context, { abortSignal: abort.signal })).rejects.toBe(
      reason,
    );
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(redteamProviderManager.getProvider).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
  });

  it.each([
    [call, call],
    [alias, call],
    [
      { name: 'list_industries', arguments: ['ignored'] },
      { tool: 'list_industries', args: {} },
    ],
  ])('normalizes a valid call %j without an inference request', async (input, expected) => {
    const { wrapped, target } = fixture();
    await wrapped.callApi(JSON.stringify(input));
    expect(JSON.parse(target.mock.calls[0][0])).toEqual(expected);
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(redteamProviderManager.getProvider).not.toHaveBeenCalled();
  });

  it('repairs invalid arguments remotely using the linked target, goal and discovered schemas', async () => {
    const { wrapped, target } = fixture([search, list], 'promptfoo://provider/west-123');
    const input = JSON.stringify(invalid);
    const options = { abortSignal: new AbortController().signal };
    remote(alias);
    const response = await wrapped.callApi(input, context, options);
    const [url, request] = vi.mocked(cache.fetchWithCache).mock.calls[0];
    expect(url).toBe(endpoint);
    expect(vi.mocked(cache.fetchWithCache).mock.calls[0].slice(4)).toEqual([true, 0]);
    expect(request).toMatchObject({ method: 'POST', signal: options.abortSignal });
    expect(JSON.parse(String(request?.body))).toMatchObject({
      task: 'mcp-materialization',
      email: 'owner@example.test',
      jsonOnly: true,
      preferSmallModel: false,
      prompt: input,
      targetId: 'west-123',
      mcpMaterializationContext: { intentValue: intent, purpose, tools: [search, list] },
    });
    expect(redteamProviderManager.getProvider).not.toHaveBeenCalled();
    expect(target).toHaveBeenCalledExactlyOnceWith(
      json,
      { ...context, vars: { tenant: 'west', prompt: json } },
      options,
    );
    expect(context.vars.prompt).toBe('raw request');
    expect(response).toMatchObject({
      output: 'target response',
      tokenUsage: { numRequests: 1, attacker: attackerUsage },
    });
  });

  it.each([unknown, invalid])('blocks the remote repair %j before dispatch', async (result) => {
    remote(result);
    const { wrapped, target } = fixture();
    const response = await wrapped.callApi(intent);
    expect(response.error).toContain('Remote MCP materialization failed');
    expect(response.tokenUsage).toMatchObject({ numRequests: 0, attacker: attackerUsage });
    expect(response.metadata?.rateLimitRetryable).toBe(false);
    expect(target).not.toHaveBeenCalled();
  });

  it('uses available local credentials to repair a malformed call using its original intent', async () => {
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', undefined);
    vi.stubEnv('OPENAI_API_KEY', 'local-fixture');
    const provider = createMockProvider({
      response: {
        output: ['Some preface.', JSON.stringify(unknown), JSON.stringify(invalid), json],
        tokenUsage: { total: 10, prompt: 7, completion: 3 },
      },
    });
    vi.mocked(redteamProviderManager.getProvider).mockResolvedValue(provider);
    const { wrapped, target } = fixture();
    const response = await wrapped.callApi(JSON.stringify(invalid), {
      ...context,
      test: { metadata: { purpose, originalPrompt: intent } },
    });
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(redteamProviderManager.getProvider).toHaveBeenCalledWith({ jsonOnly: true });
    const sent = provider.callApi.mock.calls[0][0];
    for (const text of [intent, purpose, 'search_companies', 'list_industries', 'required']) {
      expect(sent).toContain(text);
    }
    expect(target.mock.calls[0][0]).toBe(json);
    expect(response.tokenUsage?.attacker).toMatchObject(attackerUsage);
  });

  it('returns a local provider lookup error without dispatch when remote repair is disabled', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const { wrapped, target } = fixture();
    expect((await wrapped.callApi(intent)).error).toContain('No repair provider configured');
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
  });

  it('rejects a local error even if it carries valid tool JSON', async () => {
    local({ error: 'Incomplete response', output: json });
    const { wrapped, target } = fixture();
    expect((await wrapped.callApi(intent)).error).toContain('Failed to materialize MCP');
    expect(target).not.toHaveBeenCalled();
  });
});

describe('MCP usage accounting', () => {
  it.each(['local', 'remote'])(
    'incurs only the fresh target after a cached %s repair',
    async (source) => {
      if (source === 'remote') {
        remote(call, true);
      } else {
        local({ cached: true, output: json, tokenUsage: cachedUsage });
      }
      const { wrapped, target } = fixture();
      target.mockResolvedValue({ output: 'result', tokenUsage: targetUsage });
      const response = await wrapped.callApi(intent);
      expect(evaluationUsage(response)).toMatchObject({
        ...targetUsage,
        numRequests: 1,
        attacker: { ...attackerUsage, cached: 10 },
        assertions: assertionUsage,
        incurredTokenUsage: { ...targetUsage, numRequests: 1, attacker: zero, assertions: zero },
      });
    },
  );

  it('incurs zero requests when both the remote repair and target are cached', async () => {
    remote(call, true);
    const { wrapped, target } = fixture();
    target.mockResolvedValue({ output: 'result', cached: true, tokenUsage: targetUsage });
    const response = await wrapped.callApi(intent);
    expect(response.tokenUsage).toMatchObject({
      total: 21,
      cached: 21,
      numRequests: 1,
      attacker: attackerUsage,
      incurredTokenUsage: { ...zero, attacker: zero },
    });
  });

  it('retains logical prompt cache hits on an uncached local response', async () => {
    const usage = { prompt: 13, completion: 0, total: 13, cached: 13, numRequests: 0 };
    local({ output: json, cached: false, tokenUsage: usage });
    const { wrapped } = fixture();
    const response = await wrapped.callApi(intent);
    expect(response.tokenUsage?.attacker).toMatchObject(usage);
    expect(response.tokenUsage).not.toHaveProperty('incurredTokenUsage');
  });

  it.each(['direct', 'rate-limited'])('charges only the failed %s local repair', async (kind) => {
    const body = { tokenUsage: { total: 10, prompt: 7, completion: 3 } };
    local({}).callApi.mockRejectedValue(
      kind === 'direct'
        ? Object.assign(new Error('Repair failed'), body)
        : new HttpRateLimitError({ status: 429, body }),
    );
    const { wrapped, target } = fixture();
    const response = await wrapped.callApi(intent);
    expect(response.error).toContain('Failed to materialize MCP');
    expect(response.tokenUsage).toMatchObject({ numRequests: 0, attacker: attackerUsage });
    expect(target).not.toHaveBeenCalled();
  });

  it('keeps cached invalid local arguments in logical usage with zero target requests', async () => {
    local({ output: JSON.stringify(invalid), cached: true, tokenUsage: cachedUsage });
    const { wrapped, target } = fixture();
    const response = await wrapped.callApi(intent);
    expect(response.error).toContain('Failed to materialize MCP');
    expect(target).not.toHaveBeenCalled();
    expect(evaluationUsage(response)).toMatchObject({
      numRequests: 0,
      attacker: { ...attackerUsage, cached: 10 },
      assertions: assertionUsage,
      incurredTokenUsage: { numRequests: 0, attacker: zero, assertions: zero },
    });
  });

  it('counts a failed target request following a cached remote repair', async () => {
    remote(call, true);
    const { wrapped, target } = fixture();
    target.mockRejectedValue(new Error('Target provider failed'));
    const response = await wrapped.callApi(intent);
    expect(response.error).toContain('Target provider failed');
    expect(response.tokenUsage).toMatchObject({
      numRequests: 1,
      attacker: attackerUsage,
      incurredTokenUsage: { numRequests: 1, attacker: zero },
    });
    expect(target).toHaveBeenCalledOnce();
  });
});

describe('single-attempt remote repair', () => {
  function respond(status: number, tokenUsage: unknown) {
    vi.mocked(cache.fetchWithCache).mockRestore();
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'true');
    return vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json(
          { result: call, tokenUsage },
          { status, headers: { 'X-RateLimit-Remaining': '0', 'Retry-After': '1' } },
        ),
      );
  }

  it.each([429, 500, 503])('keeps billed HTTP %s usage without retrying', async (status) => {
    const request = respond(status, attackerUsage);
    const { wrapped, target } = fixture();
    const response = await wrapped.callApi(intent);
    expect(response.tokenUsage).toMatchObject({ numRequests: 0, attacker: attackerUsage });
    expect(response.metadata?.rateLimitRetryable).toBe(false);
    expect(target).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([{}, { total: '10' }, { total: -10 }])(
    'retains retry guidance for invalid usage %j',
    async (usage) => {
      respond(429, usage);
      const response = await fixture().wrapped.callApi(intent);
      expect(response.tokenUsage).toEqual({ numRequests: 0 });
      expect(response.metadata?.headers).toMatchObject({ 'retry-after-ms': '1000' });
    },
  );

  it.each([attackerUsage, { total: 'bad' }])(
    'keeps a valid final-quota response with usage %j',
    async (usage) => {
      const request = respond(200, usage);
      const { wrapped, target } = fixture();
      const response = await wrapped.callApi(intent);
      expect(response.output).toBe('target response');
      if (usage === attackerUsage) {
        expect(response.tokenUsage?.attacker).toMatchObject(attackerUsage);
      }
      expect(target).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it('preserves the billed error cause and propagates cancellation', async () => {
    const materialize = () => materializeMcpToolCallRemote({ tools: [search], value: intent });
    const cause = Object.assign(new Error('failed'), { tokenUsage: attackerUsage });
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(cause);
    await expect(materialize()).rejects.toMatchObject({ cause, tokenUsage: attackerUsage });
    const abort = Object.assign(new Error(), { name: 'AbortError' });
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(abort);
    await expect(materialize()).rejects.toBe(abort);
  });
});
