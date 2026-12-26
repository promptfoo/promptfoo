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
    expect(url.pathname).toBe('/v1/convai/agents/desk/conversations');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      status: 'completed',
      start_date: '2026-01-01',
      end_date: '2026-02-01',
      limit: '9',
    });
    expect(JSON.parse(String(result.output))).toEqual({
      agent_id: 'desk',
      total_conversations: 2,
      conversations: [
        {
          conversation_id: 'call-1',
          duration_seconds: 23,
          created_at: '2026-01-31',
          status: 'completed',
          turn_count: 2,
        },
        { conversation_id: 'call-2', status: 'failed', turn_count: 0 },
      ],
    });
    expect(result.metadata).toMatchObject({ agentId: 'desk', conversationCount: 2 });
  });

  it('requires an agent to list conversations', async () => {
    expect((await provider().callApi('*')).error).toContain('Agent ID');
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['', '/v1/convai/agents/desk/conversations', 'list conversations'],
    ['call-9', '/v1/convai/conversations/call-9', 'retrieve conversation'],
  ])('reports the diagnostic from the selected operation for %j', async (prompt, path, action) => {
    http.mockResolvedValueOnce(Response.json({ message: 'not found' }, { status: 404 }));
    const result = await provider('desk').callApi(prompt);
    expect(result.error).toContain(action);
    expect(result.error).toContain('not found');
    expect(new URL(http.mock.calls[0][0].url).pathname).toBe(path);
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
