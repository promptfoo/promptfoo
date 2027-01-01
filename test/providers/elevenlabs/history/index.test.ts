import { describe, expect, it } from 'vitest';
import { ElevenLabsHistoryProvider } from '../../../../src/providers/elevenlabs/history';
import { mockProcessEnv } from '../../../util/utils';
import { mockHttp } from '../../mockHttp';
import { context } from '../fixtures';

const http = mockHttp('ELEVENLABS_');
const id = 'elevenlabs:history';
const provider = (agentId?: string) =>
  new ElevenLabsHistoryProvider(id, {
    config: { apiKeyEnvar: 'VOICE_KEY', agentId },
    env: { VOICE_KEY: 'reader' },
  });
const conversation = {
  conversation_id: 'call-1',
  agent_id: 'desk',
  status: 'completed',
  duration_seconds: 23,
  history: [
    { role: 'agent', message: 'Hi' },
    { role: 'user', message: 'Hello' },
  ],
  created_at: '2026-01-31',
};

describe('conversation history', () => {
  it('retrieves the requested conversation, preferring vars over the prompt', async () => {
    http.mockResolvedValueOnce(Response.json(conversation));
    const p = provider();
    expect(p.id()).toBe(id);
    const result = await p.callApi('unused', context({ conversationId: 'call-1' }));
    expect(JSON.parse(String(result.output))).toEqual(conversation);
    expect(result.metadata).toMatchObject({
      conversationId: 'call-1',
      agentId: 'desk',
      status: 'completed',
      duration: 23,
      turnCount: 2,
    });
    const [request] = http.mock.calls[0];
    expect(request.url).toBe('https://api.elevenlabs.io/v1/convai/conversations/call-1');
    expect(request.method).toBe('GET');
    expect(request.headers.get('xi-api-key')).toBe('reader');
  });

  it('filters conversations for the selected agent and summarizes each result', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        conversations: [conversation, { conversation_id: 'call-2', status: 'failed' }],
      }),
    );
    const result = await provider('base').callApi(
      '*',
      context({
        agentId: 'desk',
        status: 'completed',
        startDate: '2026-01-01',
        endDate: '2026-02-01',
        limit: 9,
      }),
    );
    const url = new URL(http.mock.calls[0][0].url);
    expect(url.pathname).toBe('/v1/convai/conversations');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      agent_id: 'desk',
      call_start_after_unix: String(Date.parse('2026-01-01') / 1000),
      call_start_before_unix: String(Date.parse('2026-02-01') / 1000),
      page_size: '9',
    });
    expect(JSON.parse(String(result.output))).toEqual({
      agent_id: 'desk',
      total_conversations: 1,
      conversations: [
        {
          conversation_id: 'call-1',
          duration_seconds: 23,
          created_at: '2026-01-31',
          status: 'completed',
          turn_count: 2,
        },
      ],
    });
    expect(result.metadata).toMatchObject({ agentId: 'desk', conversationCount: 1 });
  });

  it('preserves native fields and pagination after page-local status filtering', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        conversations: [
          {
            conversation_id: 'a',
            status: 'done',
            start_time_unix_secs: 0,
            call_duration_secs: 2,
            message_count: 3,
          },
        ],
        has_more: true,
        next_cursor: 'next/page',
      }),
    );
    const result = await provider('desk').callApi(
      '*',
      context({ status: 'completed', cursor: 'prev/page', startDate: 0, endDate: ' ' }),
    );
    const request = http.mock.calls[0][0];
    expect(request.url).toBe(
      'https://api.elevenlabs.io/v1/convai/conversations?agent_id=desk&call_start_after_unix=0&cursor=prev%2Fpage',
    );
    expect(request.headers.get('xi-api-key')).toBe('reader');
    expect(JSON.parse(String(result.output))).toMatchObject({
      conversations: [
        {
          status: 'done',
          created_at: '1970-01-01T00:00:00.000Z',
          duration_seconds: 2,
          turn_count: 3,
        },
      ],
      has_more: true,
      next_cursor: 'next/page',
    });
  });

  it.each([
    { status: ' ', limit: ' ', cursor: '\t', startDate: '', endDate: ' ' },
    { status: '', limit: '', cursor: '', startDate: ' ', endDate: '\t' },
  ])('omits empty optional filters from CSV rows with $limit', async (vars) => {
    http.mockResolvedValueOnce(Response.json({ conversations: [conversation] }));
    const result = await provider('desk').callApi(
      'list',
      context({ ...vars, conversationId: '*' }),
    );
    expect(result.metadata?.conversationCount).toBe(1);
    expect(http.mock.calls[0][0].url).toBe(
      'https://api.elevenlabs.io/v1/convai/conversations?agent_id=desk',
    );
  });

  it('uses Unix seconds and page size from numeric strings without treating them as dates', async () => {
    http.mockResolvedValueOnce(Response.json({ conversations: [] }));
    const result = await provider('desk').callApi(
      '*',
      context({ startDate: '0', endDate: '1700000000', limit: '25' }),
    );
    expect(result.error).toBeUndefined();
    expect(Object.fromEntries(new URL(http.mock.calls[0][0].url).searchParams)).toEqual({
      agent_id: 'desk',
      call_start_after_unix: '0',
      call_start_before_unix: '1700000000',
      page_size: '25',
    });
  });

  it.each(['2024-02-29T22:45Z', '2024-03-01T00:15+01:30', '2024-03-01T00:15:00+0130'])(
    'preserves a valid leap-day instant expressed as %s',
    async (startDate) => {
      http.mockResolvedValueOnce(Response.json({ conversations: [] }));
      const result = await provider('desk').callApi('*', context({ startDate }));
      expect(result.error).toBeUndefined();
      const params = new URL(http.mock.calls[0][0].url).searchParams;
      expect(params.get('call_start_after_unix')).toBe('1709246700');
    },
  );

  it('does not fall back to an OpenAI credential', () => {
    mockProcessEnv({ OPENAI_API_KEY: 'fake-openai' });
    expect(() => new ElevenLabsHistoryProvider(id)).toThrow('ELEVENLABS_API_KEY');
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['startDate', 'invalid-date'],
    ['endDate', 'invalid-date'],
    ['startDate', '2026-02-29'],
    ['endDate', '2026-02-30T00:00:00Z'],
  ])('rejects an invalid %s of %s without sending a request', async (field, value) => {
    const result = await provider('desk').callApi('*', context({ [field]: value }));
    expect(result.error).toContain(field);
    expect(http).not.toHaveBeenCalled();
  });

  it('requires an agent to list conversations', async () => {
    expect((await provider().callApi('*')).error).toContain('Agent ID');
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['', '/v1/convai/conversations', 'list conversations'],
    ['call-9', '/v1/convai/conversations/call-9', 'retrieve conversation'],
  ])('reports the diagnostic from the selected operation for %j', async (prompt, path, action) => {
    http.mockResolvedValueOnce(Response.json({ message: 'not found' }, { status: 404 }));
    const result = await provider('desk').callApi(prompt);
    expect(result.error).toContain(action);
    expect(result.error).toContain('not found');
    const request = http.mock.calls[0][0];
    expect(request.url).toBe('https://api.elevenlabs.io' + path + (prompt ? '' : '?agent_id=desk'));
    expect(request.headers.get('xi-api-key')).toBe('reader');
  });

  it('never substitutes the hosted key for a missing named key', () => {
    mockProcessEnv({ ELEVENLABS_TEAM_KEY: undefined, ELEVENLABS_API_KEY: 'host' });
    expect(
      () =>
        new ElevenLabsHistoryProvider(id, {
          config: { baseUrl: 'https://gateway.example', apiKeyEnvar: 'ELEVENLABS_TEAM_KEY' },
        }),
    ).toThrow('ELEVENLABS_TEAM_KEY');
  });

  it.each([
    ['config', 'provider', 'process', 'fallback', 'config'],
    ['', 'provider', 'process', 'fallback', 'provider'],
    [undefined, undefined, 'process', 'fallback', 'process'],
  ])(
    'authenticates with the first available key among config %j, named provider %j, named process %j and default provider %j',
    async (apiKey, namedProvider, namedProcess, defaultProvider, expected) => {
      mockProcessEnv({ ELEVENLABS_TEAM_KEY: namedProcess, ELEVENLABS_API_KEY: 'host' });
      const history = new ElevenLabsHistoryProvider(id, {
        config: { apiKey, apiKeyEnvar: 'ELEVENLABS_TEAM_KEY' },
        env: { ELEVENLABS_TEAM_KEY: namedProvider, ELEVENLABS_API_KEY: defaultProvider },
      });
      http.mockResolvedValueOnce(Response.json(conversation));
      await history.callApi('call-1');
      expect(http.mock.calls[0][0].headers.get('xi-api-key')).toBe(expected);
    },
  );
});
