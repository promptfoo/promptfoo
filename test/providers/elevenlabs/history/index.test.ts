import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsClient } from '../../../../src/providers/elevenlabs/client';
import { ElevenLabsHistoryProvider } from '../../../../src/providers/elevenlabs/history';
import { mockProcessEnv } from '../../../util/utils';

import type { CallApiContextParams } from '../../../../src/types/providers';

// Mock dependencies
vi.mock('../../../../src/providers/elevenlabs/client');

describe('ElevenLabsHistoryProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessEnv({ ELEVENLABS_API_KEY: 'test-api-key' });
  });

  afterEach(() => {
    mockProcessEnv({ ELEVENLABS_API_KEY: undefined });
  });

  describe('constructor', () => {
    it('should create provider with default configuration', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      expect(provider).toBeDefined();
      expect(provider.id()).toBe('elevenlabs:history');
    });

    it('should throw error when API key is missing', () => {
      mockProcessEnv({ ELEVENLABS_API_KEY: undefined });

      expect(() => new ElevenLabsHistoryProvider('elevenlabs:history')).toThrow(
        'ELEVENLABS_API_KEY environment variable is not set',
      );
    });

    it('should use custom configuration', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: {
          agentId: 'test-agent-123',
          timeout: 60000,
        },
      });

      expect(provider.config.agentId).toBe('test-agent-123');
      expect(provider.config.timeout).toBe(60000);
    });

    it('should use custom label if provided', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        label: 'Custom History Label',
      });

      expect(provider.id()).toBe('Custom History Label');
    });
  });

  describe('id()', () => {
    it('should return correct provider ID', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      expect(provider.id()).toBe('elevenlabs:history');
    });
  });

  describe('toString()', () => {
    it('should return human-readable string', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');
      const str = provider.toString();

      expect(str).toContain('ElevenLabs History Provider');
    });

    it('should include agent ID if configured', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'test-agent' },
      });
      const str = provider.toString();

      expect(str).toContain('test-agent');
    });
  });

  describe('API key resolution', () => {
    it('should use config API key over environment variable', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { apiKey: 'config-key' },
      });

      expect(provider).toBeDefined();
    });

    it('should use environment variable when config key not provided', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      expect(provider).toBeDefined();
    });

    it('should support custom API key environment variable', () => {
      mockProcessEnv({ CUSTOM_ELEVENLABS_KEY: 'custom-key' });

      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { apiKeyEnvar: 'CUSTOM_ELEVENLABS_KEY' },
      });

      expect(provider).toBeDefined();

      mockProcessEnv({ CUSTOM_ELEVENLABS_KEY: undefined });
    });
  });

  describe('callApi - single conversation retrieval', () => {
    it('should retrieve specific conversation by ID', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      const mockConversation = {
        conversation_id: 'conv-123',
        agent_id: 'agent-456',
        status: 'completed',
        duration_seconds: 120,
        history: [
          { role: 'agent', message: 'Hello' },
          { role: 'user', message: 'Hi' },
        ],
      };

      (provider as any).client.get = vi.fn().mockResolvedValue(mockConversation);

      const response = await provider.callApi('conv-123');

      expect(response.output).toBeDefined();
      expect(response.error).toBeUndefined();
      expect(response.metadata).toMatchObject({
        conversationId: 'conv-123',
        agentId: 'agent-456',
        status: 'completed',
        duration: 120,
        turnCount: 2,
        latency: expect.any(Number),
      });
    });

    it('should retrieve conversation from context vars', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      const mockConversation = {
        conversation_id: 'conv-456',
        agent_id: 'agent-123',
        status: 'completed',
        duration_seconds: 60,
        history: [],
      };

      (provider as any).client.get = vi.fn().mockResolvedValue(mockConversation);

      const response = await provider.callApi('', {
        vars: { conversationId: 'conv-456' },
      } as unknown as CallApiContextParams);

      expect(response.error).toBeUndefined();
      expect(response.metadata?.conversationId).toBe('conv-456');
    });

    it('should handle API errors when retrieving conversation', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      (provider as any).client.get = vi.fn().mockRejectedValue(new Error('Not found'));

      const response = await provider.callApi('conv-999');

      expect(response.error).toContain('Failed to retrieve conversation');
    });
  });

  describe('callApi - list conversations', () => {
    it.each([undefined, null, '', ' \t\n '])('omits unset pagination options %j', async (limit) => {
      vi.mocked(ElevenLabsClient.prototype.get).mockResolvedValue({ conversations: [] });
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent' },
      });

      const response = await provider.callApi('*', {
        vars: { limit, cursor: limit },
      } as unknown as CallApiContextParams);

      expect(response.error).toBeUndefined();
      expect(ElevenLabsClient.prototype.get).toHaveBeenCalledWith(
        '/convai/conversations?agent_id=agent',
      );
    });

    it.each([25, '25'])('preserves a supplied page size %j', async (limit) => {
      vi.mocked(ElevenLabsClient.prototype.get).mockResolvedValue({ conversations: [] });
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent' },
      });

      const response = await provider.callApi('*', {
        vars: { limit },
      } as unknown as CallApiContextParams);

      expect(response.error).toBeUndefined();
      expect(ElevenLabsClient.prototype.get).toHaveBeenCalledWith(
        '/convai/conversations?agent_id=agent&page_size=25',
      );
    });

    it.each([
      { startDate: '', endDate: '', query: '' },
      { startDate: ' \t ', endDate: ' \n ', query: '' },
      { startDate: '', endDate: 0, query: '&call_start_before_unix=0' },
      { startDate: ' \t ', endDate: '0', query: '&call_start_before_unix=0' },
      { startDate: 0, endDate: '', query: '&call_start_after_unix=0' },
      { startDate: '0', endDate: ' \t ', query: '&call_start_after_unix=0' },
    ])(
      'omits blank date bounds with startDate=$startDate and endDate=$endDate',
      async ({ startDate, endDate, query }) => {
        vi.mocked(ElevenLabsClient.prototype.get).mockResolvedValue({ conversations: [] });
        const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
          config: { agentId: 'agent' },
        });

        const response = await provider.callApi('*', {
          vars: { startDate, endDate },
        } as unknown as CallApiContextParams);

        expect(response.error).toBeUndefined();
        expect(ElevenLabsClient.prototype.get).toHaveBeenCalledWith(
          `/convai/conversations?agent_id=agent${query}`,
        );
      },
    );

    it.each([0, '0'])('preserves epoch-zero date bounds supplied as %j', async (startDate) => {
      vi.mocked(ElevenLabsClient.prototype.get).mockResolvedValue({
        conversations: [],
        has_more: false,
        next_cursor: null,
      });
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent' },
      });
      const response = await provider.callApi('*', {
        vars: { startDate, endDate: '60' },
      } as unknown as CallApiContextParams);
      expect(response.error).toBeUndefined();
      expect(ElevenLabsClient.prototype.get).toHaveBeenCalledWith(
        '/convai/conversations?agent_id=agent&call_start_after_unix=0&call_start_before_unix=60',
      );
      expect(JSON.parse(response.output as string)).toMatchObject({
        total_conversations: 0,
        has_more: false,
        next_cursor: null,
      });
    });

    it.each(['startDate', 'endDate'])(
      'reports an invalid %s without a request',
      async (variable) => {
        const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
          config: { agentId: 'agent' },
        });
        const response = await provider.callApi('*', {
          vars: { [variable]: 'invalid-date' },
        } as unknown as CallApiContextParams);
        expect(response.error).toContain(`Invalid ${variable}`);
        expect(ElevenLabsClient.prototype.get).not.toHaveBeenCalled();
      },
    );

    it('uses the native list route, page parameters and summary fields', async () => {
      vi.mocked(ElevenLabsClient.prototype.get).mockResolvedValue({
        conversations: [
          {
            conversation_id: 'conv-native',
            status: 'done',
            start_time_unix_secs: 1704067200,
            call_duration_secs: 0,
            message_count: 4,
          },
        ],
        has_more: true,
        next_cursor: 'next/page',
      });
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent/a&b' },
      });
      const response = await provider.callApi('*', {
        vars: { limit: 5, cursor: 'previous/page' },
      } as unknown as CallApiContextParams);
      const url = new URL(
        vi.mocked(ElevenLabsClient.prototype.get).mock.calls[0][0],
        'https://example.test',
      );
      expect(url.pathname).toBe('/convai/conversations');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        agent_id: 'agent/a&b',
        page_size: '5',
        cursor: 'previous/page',
      });
      expect(JSON.parse(response.output as string)).toMatchObject({
        total_conversations: 1,
        has_more: true,
        next_cursor: 'next/page',
        conversations: [
          {
            conversation_id: 'conv-native',
            duration_seconds: 0,
            turn_count: 4,
            created_at: '2024-01-01T00:00:00.000Z',
          },
        ],
      });
    });

    it('should require agent ID to list conversations', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      const response = await provider.callApi('*');

      expect(response.error).toContain('Agent ID is required');
    });

    it('should list conversations for configured agent', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent-123' },
      });

      const mockResponse = {
        conversations: [
          {
            conversation_id: 'conv-1',
            agent_id: 'agent-123',
            status: 'completed',
            duration_seconds: 120,
            history: [{ role: 'agent', message: 'Hello' }],
            created_at: '2024-01-01T00:00:00Z',
          },
          {
            conversation_id: 'conv-2',
            agent_id: 'agent-123',
            status: 'failed',
            duration_seconds: 30,
            history: [],
            created_at: '2024-01-02T00:00:00Z',
          },
        ],
      };

      (provider as any).client.get = vi.fn().mockResolvedValue(mockResponse);

      const response = await provider.callApi('');

      expect(response.error).toBeUndefined();
      expect(response.metadata).toMatchObject({
        agentId: 'agent-123',
        conversationCount: 2,
        latency: expect.any(Number),
      });
    });

    it('should list conversations for agent from context vars', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      const mockResponse = {
        conversations: [
          {
            conversation_id: 'conv-1',
            agent_id: 'agent-456',
            status: 'completed',
            duration_seconds: 90,
            history: [],
            created_at: '2024-01-01T00:00:00Z',
          },
        ],
      };

      (provider as any).client.get = vi.fn().mockResolvedValue(mockResponse);

      const response = await provider.callApi('', {
        vars: { agentId: 'agent-456' },
      } as unknown as CallApiContextParams);

      expect(response.error).toBeUndefined();
      expect(response.metadata?.agentId).toBe('agent-456');
      expect(response.metadata?.conversationCount).toBe(1);
    });

    it('should support filtering conversations by status', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent-123' },
      });

      const mockResponse = {
        conversations: [
          { conversation_id: 'kept', status: 'done' },
          { conversation_id: 'excluded', status: 'failed' },
        ],
      };

      (provider as any).client.get = vi.fn().mockResolvedValue(mockResponse);

      const response = await provider.callApi('', {
        vars: { status: 'completed' },
      } as unknown as CallApiContextParams);

      expect((provider as any).client.get).not.toHaveBeenCalledWith(
        expect.stringContaining('status='),
      );
      expect(JSON.parse(response.output as string)).toMatchObject({
        total_conversations: 1,
        conversations: [{ conversation_id: 'kept' }],
      });
    });

    it('should support filtering conversations by date range', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent-123' },
      });

      const mockResponse = { conversations: [] };

      const mockGet = vi.fn().mockResolvedValue(mockResponse);
      (provider as any).client.get = mockGet;

      await provider.callApi('', {
        vars: {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
        },
      } as unknown as CallApiContextParams);

      const callArg = mockGet.mock.calls[0][0];
      expect(callArg).toContain('call_start_after_unix=1704067200');
      expect(callArg).toContain('call_start_before_unix=1706659200');
    });

    it('should handle API errors when listing conversations', async () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { agentId: 'agent-123' },
      });

      (provider as any).client.get = vi.fn().mockRejectedValue(new Error('API Error'));

      const response = await provider.callApi('');

      expect(response.error).toContain('Failed to list conversations');
    });
  });

  describe('error handling', () => {
    it('should throw meaningful error when API key is missing', () => {
      mockProcessEnv({ ELEVENLABS_API_KEY: undefined });

      expect(() => new ElevenLabsHistoryProvider('elevenlabs:history')).toThrow(
        /ELEVENLABS_API_KEY/i,
      );
    });

    it('should handle invalid configuration gracefully', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: {
          timeout: -1, // Invalid timeout
        },
      });

      expect(provider).toBeDefined();
    });
  });

  describe('configuration', () => {
    it('should use default timeout if not specified', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history');

      expect(provider.config.timeout).toBe(30000);
    });

    it('should use custom timeout if specified', () => {
      const provider = new ElevenLabsHistoryProvider('elevenlabs:history', {
        config: { timeout: 60000 },
      });

      expect(provider.config.timeout).toBe(60000);
    });
  });
});
