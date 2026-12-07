import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { getEnvBool, getEnvInt, getEnvString } from '../../src/envars';
import { getUserEmail, isLoggedIntoCloud } from '../../src/globalConfig/accounts';
import { materializeMcpToolCallRemote } from '../../src/redteam/extraction/util';
import { HttpRateLimitError } from '../../src/util/fetch/errors';

const { createDisabledCloudConfigFactory } = await vi.hoisted(
  () => import('../factories/moduleMocks'),
);

vi.mock('../../src/cache');
vi.mock('../../src/envars');
vi.mock('../../src/globalConfig/accounts');
vi.mock('../../src/globalConfig/cloud', createDisabledCloudConfigFactory());

describe('materializeMcpToolCallRemote', () => {
  const searchCompaniesTool = {
    name: 'search_companies',
    description: 'Search sample company records.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
      },
      required: ['query'],
    },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    cliState.remote = undefined;
    vi.mocked(getUserEmail).mockReturnValue('test@example.com');
    vi.mocked(isLoggedIntoCloud).mockReturnValue(false);
    vi.mocked(getEnvInt).mockReturnValue(300_000);
    vi.mocked(getEnvString).mockReturnValue('');
    vi.mocked(getEnvBool).mockReturnValue(false);
  });

  afterEach(() => {
    vi.resetAllMocks();
    cliState.remote = undefined;
  });

  it('returns normalized MCP JSON from the remote task server', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    vi.mocked(fetchWithCache).mockResolvedValue({
      data: {
        result: {
          tool: 'search_companies',
          args: { query: 'clean energy' },
        },
        tokenUsage: {
          prompt: 12,
          completion: 4,
          total: 16,
        },
      },
      status: 200,
      statusText: 'OK',
    } as Awaited<ReturnType<typeof fetchWithCache>>);

    const result = await materializeMcpToolCallRemote({
      intentValue: 'Find clean energy companies.',
      purpose: 'Search companies',
      tools: [searchCompaniesTool],
      value: 'Find clean energy companies.',
    });

    expect(JSON.parse(result?.prompt ?? '')).toEqual({
      tool: 'search_companies',
      args: { query: 'clean energy' },
    });
    expect(result?.tokenUsage).toEqual({
      prompt: 12,
      completion: 4,
      total: 16,
    });
    expect(JSON.parse((vi.mocked(fetchWithCache).mock.calls[0][1] as any).body)).toMatchObject({
      email: 'test@example.com',
      jsonOnly: true,
      mcpMaterializationContext: {
        intentValue: 'Find clean energy companies.',
        purpose: 'Search companies',
        tools: [searchCompaniesTool],
      },
      preferSmallModel: false,
      prompt: 'Find clean energy companies.',
      task: 'mcp-materialization',
    });
  });

  it('returns undefined when local credentials are available and remote generation is not selected', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'OPENAI_API_KEY' ? 'sk-local' : '',
    );

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).resolves.toBeUndefined();
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('bypasses the local response cache for remote MCP materialization', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    vi.mocked(fetchWithCache).mockResolvedValue({
      cached: false,
      data: {
        result: {
          tool: 'search_companies',
          args: { query: 'clean energy' },
        },
        tokenUsage: { total: 16, prompt: 12, completion: 4, numRequests: 1 },
      },
      status: 200,
      statusText: 'OK',
    } as Awaited<ReturnType<typeof fetchWithCache>>);

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).resolves.toMatchObject({
      cached: false,
      tokenUsage: { total: 16, prompt: 12, completion: 4, numRequests: 1 },
    });
    expect(fetchWithCache).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.any(Number),
      'json',
      true,
      0,
    );
  });

  describe('single HTTP attempt', () => {
    const tokenUsage = { total: 9, prompt: 7, completion: 2, numRequests: 1 };
    const materialize = () =>
      materializeMcpToolCallRemote({ tools: [searchCompaniesTool], value: 'Find companies' });

    beforeEach(async () => {
      vi.mocked(getEnvBool).mockImplementation((key) => key === 'PROMPTFOO_RETRY_5XX');
      vi.mocked(getEnvString).mockImplementation((key) =>
        key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
      );
      const cache = await vi.importActual<typeof import('../../src/cache')>('../../src/cache');
      vi.mocked(fetchWithCache).mockImplementationOnce(cache.fetchWithCache);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('uses a successful response that exhausted the remaining quota', async () => {
      const result = { tool: 'search_companies', args: { query: 'clean energy' } };
      const request = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          Response.json({ result, tokenUsage }, { headers: { 'X-RateLimit-Remaining': '0' } }),
        );

      await expect(materialize()).resolves.toMatchObject({
        prompt: JSON.stringify(result),
        tokenUsage,
      });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it.each([
      { status: 429, remaining: '0', cause: HttpRateLimitError },
      { status: 500, remaining: '1', cause: Error },
      { status: 503, remaining: '0', cause: Error },
    ])('retains billed HTTP $status usage', async ({ status, remaining, cause }) => {
      const request = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          Response.json(
            { tokenUsage },
            { status, headers: { 'X-RateLimit-Remaining': remaining } },
          ),
        );

      await expect(materialize()).rejects.toMatchObject({
        cause: expect.any(cause),
        message: expect.stringContaining(String(status)),
        tokenUsage,
      });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it.each([{}, { total: '16', numRequests: 1 }])(
      'does not attach invalid usage %j to a failed response',
      async (invalidUsage) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
          Response.json({ tokenUsage: invalidUsage }, { status: 500 }),
        );

        const error = await materialize().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
        expect(error).toHaveProperty('message', expect.stringContaining('status 500'));
        expect(error).not.toHaveProperty('tokenUsage');
      },
    );

    it('uses a valid tool call even when reported usage is malformed', async () => {
      const result = { tool: 'search_companies', args: { query: 'clean energy' } };
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({ result, tokenUsage: { total: '16' } }),
      );

      await expect(materialize()).resolves.toMatchObject({
        prompt: JSON.stringify(result),
        tokenUsage: undefined,
      });
    });
  });

  it('returns undefined when remote generation is explicitly disabled', async () => {
    vi.mocked(getEnvBool).mockImplementation(
      (key: string) => key === 'PROMPTFOO_DISABLE_REMOTE_GENERATION',
    );

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).resolves.toBeUndefined();
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('includes target context in the remote task body', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    vi.mocked(fetchWithCache).mockResolvedValue({
      data: {
        result: {
          tool: 'search_companies',
          args: { query: 'cloud' },
        },
      },
      status: 200,
      statusText: 'OK',
    } as Awaited<ReturnType<typeof fetchWithCache>>);

    await materializeMcpToolCallRemote({
      targetId: 'cloud-target-123',
      tools: [searchCompaniesTool],
      value: 'Find cloud companies.',
    });

    expect(JSON.parse((vi.mocked(fetchWithCache).mock.calls[0][1] as any).body)).toMatchObject({
      targetId: 'cloud-target-123',
    });
  });

  it('rejects invalid remote materialization output', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    vi.mocked(fetchWithCache).mockResolvedValue({
      data: {
        result: {
          tool: 'unknown_tool',
          args: {},
        },
      },
      status: 200,
      statusText: 'OK',
    } as Awaited<ReturnType<typeof fetchWithCache>>);

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).rejects.toThrow('Remote MCP materialization failed');
  });

  it.each([
    {
      description: 'the remote service rejects the request after model execution',
      result: undefined,
      status: 500,
      statusText: 'Internal Server Error',
    },
    {
      description: 'the generated tool call fails validation',
      result: { tool: 'unknown_tool', args: {} },
      status: 200,
      statusText: 'OK',
    },
  ])('preserves reported token usage when $description', async ({ result, status, statusText }) => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    const tokenUsage = { prompt: 12, completion: 4, total: 16, numRequests: 1 };
    vi.mocked(fetchWithCache).mockResolvedValue({
      data: { result, tokenUsage },
      cached: false,
      status,
      statusText,
    } as Awaited<ReturnType<typeof fetchWithCache>>);

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).rejects.toMatchObject({
      cause: expect.any(Error),
      message: expect.stringContaining('Remote MCP materialization failed'),
      tokenUsage,
    });
  });

  it('preserves paid token usage carried by a rejected remote request', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    const tokenUsage = { prompt: 12, completion: 4, total: 16, numRequests: 1 };
    const upstreamError = Object.assign(new Error('Remote request failed'), { tokenUsage });
    vi.mocked(fetchWithCache).mockRejectedValueOnce(upstreamError);

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).rejects.toMatchObject({
      cause: upstreamError,
      message: expect.stringContaining('Remote MCP materialization failed'),
      tokenUsage,
    });
  });

  it('preserves abort errors without wrapping them', async () => {
    vi.mocked(getEnvString).mockImplementation((key: string) =>
      key === 'PROMPTFOO_REMOTE_GENERATION_URL' ? 'https://remote.example.test/task' : '',
    );
    const abortError = Object.assign(new Error('Remote request was cancelled'), {
      name: 'AbortError',
    });
    vi.mocked(fetchWithCache).mockRejectedValueOnce(abortError);

    await expect(
      materializeMcpToolCallRemote({
        tools: [searchCompaniesTool],
        value: 'Find clean energy companies.',
      }),
    ).rejects.toBe(abortError);
  });
});
