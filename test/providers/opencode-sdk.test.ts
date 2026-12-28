import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';

import { createOpencodeClient as createInstalledOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, disableCache, enableCache } from '../../src/cache';
import logger from '../../src/logger';
import { initializeAgenticCache } from '../../src/providers/agentic-utils';
import {
  convertPermissionConfigToRuleset,
  FS_READONLY_TOOLS,
  OpenCodeSDKProvider,
} from '../../src/providers/opencode-sdk';
import { ProviderRegistry, providerRegistry } from '../../src/providers/providerRegistry';
import { createAnthropicEnvOptions } from '../factories/literalFixtures';
import { createDeferred, mockProcessEnv } from '../util/utils';
import type { MockInstance } from 'vitest';

import type { OpenCodeSDKConfig } from '../../src/providers/opencode-sdk';
import type { CallApiContextParams } from '../../src/types/index';

const createSkillEnabledOptions = () => ({
  config: { tools: { skill: true } },
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
});

const createIntermediateSkillMessage = () => ({
  info: { id: 'intermediate-msg-1', role: 'assistant' },
  parts: [
    {
      type: 'tool' as const,
      tool: 'skill',
      state: { status: 'completed', input: { name: 'code-standards' } },
    },
  ],
});

const createCurrentAssistantAnchor = () => ({
  id: 'assistant-msg-1',
  parentID: 'user-msg-1',
});

const createStructuredTaskOptions = () => ({
  config: {
    format: {
      type: 'json_schema' as const,
      schema: {
        type: 'object' as const,
        properties: {
          language: { type: 'string' as const },
          task: { type: 'string' as const },
        },
        required: ['language', 'task'],
      },
    },
  },
  env: { OPENAI_API_KEY: 'test-api-key' },
});

const createOldSkillMessage = () => ({
  info: { id: 'assistant-msg-0', role: 'assistant' },
  parts: [createSkillPart('old-skill', 'old-skill', '/repo/.agents/skills/old-skill')],
});

const createSkillPart = (
  name: string = 'review-standards',
  stateMetadataName: string = 'review-standards',
  dir: string = '/repo/.agents/skills/review-standards',
) => ({
  type: 'tool' as const,
  tool: 'skill',
  state: {
    status: 'completed',
    input: { name },
    metadata: {
      name: stateMetadataName,
      dir,
    },
  },
});

const createConversationMessage = (id: string, role: string, text: string) => ({
  info: { id, role },
  parts: [{ type: 'text' as const, text }],
});

const createPersistentSessionOptions = () => ({
  config: { persist_sessions: true },
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
});

const createWeatherMcpConfig = () => ({
  weather: {
    type: 'local' as const,
    command: ['deterministic-weather-mcp'],
  },
});

vi.mock('../../src/cliState', () => ({
  default: { basePath: '/test/basePath' },
  basePath: '/test/basePath',
}));
vi.mock('../../src/esm', async (importOriginal) => ({
  ...(await importOriginal()),
  importModule: vi.fn(),
}));
// Mock @opencode-ai/sdk to fail on direct import, forcing fallback to smart resolution
vi.mock('@opencode-ai/sdk', () => {
  throw new Error('Direct import blocked - use smart ESM resolution');
});
vi.mock('@opencode-ai/sdk/v2', () => {
  throw new Error('Direct import blocked - use smart ESM resolution');
});
// Mock node:module createRequire for ESM package resolution
vi.mock('node:module', async (importOriginal) => ({
  ...(await importOriginal()),
  createRequire: vi.fn(() => ({
    resolve: vi.fn((pkg: string) => {
      if (pkg === '@opencode-ai/sdk/package.json') {
        return '/test/basePath/node_modules/@opencode-ai/sdk/package.json';
      }
      throw new Error(`Cannot find module '${pkg}'`);
    }),
  })),
}));

// Mock OpenCode SDK client
const mockSessionCreate = vi.fn();
const mockSessionPrompt = vi.fn();
const mockSessionMessages = vi.fn();
const mockSessionDelete = vi.fn();
const mockSessionList = vi.fn();
const mockSessionAbort = vi.fn();

// Mock server
const mockServerClose = vi.fn();

// Mock createOpencode function that returns { client, server }
const mockCreateOpencode = vi.fn();
const mockCreateOpencodeClient = vi.fn();

// Mock client with session.prompt(). Defined at module scope so tests that install their own
// createOpencode implementation can hand back the same client the default setup uses.
const mockClient = {
  session: {
    create: mockSessionCreate,
    prompt: mockSessionPrompt,
    messages: mockSessionMessages,
    delete: mockSessionDelete,
    list: mockSessionList,
    abort: mockSessionAbort,
  },
};

// Helper to create mock session create response
// SDK returns: { id, title, version, time }
const createMockSessionResponse = (id = 'test-session-123') => ({
  id,
  title: `promptfoo-${Date.now()}`,
  version: 1,
  time: new Date().toISOString(),
});

// Helper to create mock prompt response
// SDK session.prompt() returns: { info: AssistantMessage, parts: Part[] }
const createMockPromptResponse = (
  parts: Array<{
    type: string;
    text?: string;
    tool?: string;
    state?: {
      status?: string;
      input?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    };
  }>,
  tokens?: {
    total?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache?:
      | number
      | {
          read?: number;
          write?: number;
        };
  },
  cost?: number,
  structured?: unknown,
) => ({
  data: {
    info: {
      id: 'msg-123',
      sessionID: 'test-session-123',
      role: 'assistant',
      parentID: 'user-msg-123',
      modelID: 'claude-sonnet-4-20250514',
      providerID: 'anthropic',
      mode: 'default',
      path: { cwd: '/test', root: '/test' },
      tokens: tokens
        ? {
            input: tokens.input ?? 0,
            output: tokens.output ?? 0,
            ...(tokens.total === undefined ? {} : { total: tokens.total }),
            ...(tokens.reasoning === undefined ? {} : { reasoning: tokens.reasoning }),
            ...(tokens.cache === undefined ? {} : { cache: tokens.cache }),
          }
        : undefined,
      ...(cost === undefined ? {} : { cost }),
      structured,
      time: { created: Date.now() },
    },
    parts,
  },
});

// Helper to stamp history anchors onto a mock prompt response. The provider
// slices session history between the assistant message's parentID (start) and
// its own id (end), so tests that exercise skill tracking need both set.
const createMockPromptResponseWithAnchors = (
  text: string,
  anchors: { id: string; parentID: string },
) => {
  const base = createMockPromptResponse([{ type: 'text', text }]);
  return { data: { ...base.data, info: { ...base.data.info, ...anchors } } };
};

const importV1Sdk = async (modulePath: string) => {
  if (/[/\\]dist[/\\]v2[/\\]/.test(modulePath)) {
    throw new Error('v2 unavailable');
  }
  return {
    createOpencode: mockCreateOpencode,
    createOpencodeClient: mockCreateOpencodeClient,
  };
};

describe('OpenCodeSDKProvider', () => {
  let tempDirSpy: MockInstance;
  let statSyncSpy: MockInstance;
  let rmSpy: MockInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Fully reset session mocks (calls + queued implementations) so a
    // mockImplementationOnce in one test cannot leak into another under
    // random test ordering.
    mockSessionCreate.mockReset();
    mockSessionPrompt.mockReset();
    mockSessionMessages.mockReset();
    mockSessionDelete.mockReset();
    mockSessionAbort.mockReset();
    mockServerClose.mockReset();

    // Setup mock server
    const mockServer = {
      url: 'http://127.0.0.1:4096',
      close: mockServerClose,
    };

    // Setup createOpencode mock
    mockCreateOpencode.mockResolvedValue({
      client: mockClient,
      server: mockServer,
    });

    mockCreateOpencodeClient.mockReturnValue(mockClient);

    // Setup importModule to return our mocks
    const { importModule } = await import('../../src/esm');
    vi.mocked(importModule).mockResolvedValue({
      createOpencode: mockCreateOpencode,
      createOpencodeClient: mockCreateOpencodeClient,
    });

    // Default session mocks
    mockSessionCreate.mockResolvedValue(createMockSessionResponse());
    mockSessionPrompt.mockResolvedValue(
      createMockPromptResponse(
        [{ type: 'text', text: 'Test response' }],
        { input: 10, output: 20 },
        0.001,
      ),
    );
    mockSessionDelete.mockResolvedValue(undefined);
    mockSessionAbort.mockResolvedValue(undefined);
    mockSessionMessages.mockResolvedValue([]);

    // File system mocks
    tempDirSpy = vi.spyOn(fs, 'mkdtempSync').mockReturnValue('/tmp/test-temp-dir');
    statSyncSpy = vi.spyOn(fs, 'statSync').mockReturnValue({
      isDirectory: () => true,
      mtimeMs: 1234567890,
    } as fs.Stats);
    rmSpy = vi.spyOn(fsPromises, 'rm').mockResolvedValue(undefined);
    vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
    // Mock readFileSync to return package.json for SDK resolution
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath: fs.PathOrFileDescriptor) => {
      if (String(filePath).includes('@opencode-ai/sdk/package.json')) {
        return JSON.stringify({
          name: '@opencode-ai/sdk',
          exports: {
            '.': {
              import: './dist/index.js',
              types: './dist/index.d.ts',
            },
            './v2': {
              import: './dist/v2/index.js',
              types: './dist/v2/index.d.ts',
            },
          },
        });
      }
      return '';
    });
  });

  afterEach(async () => {
    // Providers that started a (mock) local server register themselves for shutdown.
    await providerRegistry.shutdownAll();
    vi.restoreAllMocks();
    await clearCache();
  });

  describe('constructor', () => {
    it('should initialize with default config', () => {
      const provider = new OpenCodeSDKProvider();

      expect(provider.config).toEqual({});
      expect(provider.id()).toBe('opencode:sdk');
    });

    it('should initialize with custom config', () => {
      const config = {
        apiKey: 'test-key',
        model: 'claude-sonnet-4-20250514',
        provider_id: 'anthropic',
      };

      const provider = new OpenCodeSDKProvider({ config });

      expect(provider.config).toEqual(config);
      expect(provider.getApiKey()).toBe('test-key');
    });

    it('should use custom id when provided', () => {
      const provider = new OpenCodeSDKProvider({ id: 'custom-provider-id' });

      expect(provider.id()).toBe('custom-provider-id');
    });
  });

  describe('getApiKey', () => {
    it.each([
      ['openai', 'OPENAI_API_KEY'],
      ['anthropic', 'ANTHROPIC_API_KEY'],
      ['google', 'GOOGLE_API_KEY'],
    ])('uses the winning Windows credential alias for %s', (providerId, key) => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      const provider = new OpenCodeSDKProvider({
        config: { provider_id: providerId },
        env: { [key]: 'file-key', [key.toLowerCase()]: 'provider-key' },
      });
      expect(provider.getApiKey()).toBe('provider-key');
    });

    it.each([
      ['openai', 'OPENAI_API_KEY'],
      ['anthropic', 'ANTHROPIC_API_KEY'],
      ['google', 'GOOGLE_API_KEY'],
    ])('preserves case-sensitive POSIX credentials for %s', (providerId, key) => {
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      const provider = new OpenCodeSDKProvider({
        config: { provider_id: providerId },
        env: { [key]: 'file-key', [key.toLowerCase()]: 'provider-key' },
      });
      expect(provider.getApiKey()).toBe('file-key');
    });

    it('ignores undefined Windows credential aliases', () => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      const provider = new OpenCodeSDKProvider({
        config: { provider_id: 'openai' },
        env: { OPENAI_API_KEY: 'file-key', openai_api_key: undefined },
      });
      expect(provider.getApiKey()).toBe('file-key');
    });

    it('should prioritize config apiKey', () => {
      const provider = new OpenCodeSDKProvider({
        config: { apiKey: 'config-key' },
        env: { ANTHROPIC_API_KEY: 'env-key' },
      });

      expect(provider.getApiKey()).toBe('config-key');
    });

    it('should use ANTHROPIC_API_KEY for anthropic provider', () => {
      const provider = new OpenCodeSDKProvider({
        config: { provider_id: 'anthropic' },
        env: { ANTHROPIC_API_KEY: 'anthropic-key' },
      });

      expect(provider.getApiKey()).toBe('anthropic-key');
    });

    it('should use OPENAI_API_KEY for openai provider', () => {
      const provider = new OpenCodeSDKProvider({
        config: { provider_id: 'openai' },
        env: { OPENAI_API_KEY: 'openai-key' },
      });

      expect(provider.getApiKey()).toBe('openai-key');
    });

    it('should fall back to common env vars', () => {
      const provider = new OpenCodeSDKProvider({
        env: { ANTHROPIC_API_KEY: 'fallback-key' },
      });

      expect(provider.getApiKey()).toBe('fallback-key');
    });
  });

  describe('toString', () => {
    it('should return provider description', () => {
      const provider = new OpenCodeSDKProvider();
      expect(provider.toString()).toBe('[OpenCode SDK Provider]');
    });
  });

  describe('callApi', () => {
    describe('basic functionality', () => {
      it('passes scoped env-file defaults to the server while preserving provider overrides', async () => {
        const { default: cliState } =
          await vi.importActual<typeof import('../../src/cliState')>('../../src/cliState');
        const restoreEnv = mockProcessEnv({ PROMPTFOO_REVIEW_ENV_PROBE: 'host' });
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([{ type: 'text', text: 'ok' }]),
        );
        try {
          const provider = new OpenCodeSDKProvider({
            env: { ANTHROPIC_API_KEY: 'provider-key' },
          });
          const result = await cliState.withEnvFileOverrides(
            { PROMPTFOO_REVIEW_ENV_PROBE: 'file', ANTHROPIC_API_KEY: 'file-key' },
            () => provider.callApi('Test prompt'),
          );
          expect(result.output).toBe('ok');
          expect(mockCreateOpencode).toHaveBeenCalledWith(
            expect.objectContaining({
              env: expect.objectContaining({
                PROMPTFOO_REVIEW_ENV_PROBE: 'file',
                ANTHROPIC_API_KEY: 'provider-key',
              }),
            }),
          );
          expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
        } finally {
          restoreEnv();
        }
      });

      it('should successfully call API with simple prompt', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse(
            [{ type: 'text', text: 'Test response' }],
            { input: 10, output: 20 },
            0.001,
          ),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Test response');
        expect(result.tokenUsage).toEqual({
          prompt: 10,
          completion: 20,
          total: 30,
        });
        expect(result.cost).toBe(0.001);
        expect(result.sessionId).toBe('test-session-123');
        expect(result.error).toBeUndefined();

        // Verify session.create was called with body.title
        expect(mockSessionCreate).toHaveBeenCalledTimes(1);
        expect(mockSessionCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            title: expect.stringMatching(/^promptfoo-\d+$/),
          }),
        );

        // Verify session.prompt was called with the flattened v2 parameter shape
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'test-session-123',
            parts: [{ type: 'text', text: 'Test prompt' }],
          }),
        );
      });

      it('should leave cost undefined when OpenCode does not report one', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([{ type: 'text', text: 'No cost response' }], {
            input: 5,
            output: 10,
          }),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeUndefined();
      });

      it('should preserve reasoning and cache token details', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse(
            [{ type: 'text', text: 'Test response' }],
            {
              input: 10,
              output: 20,
              total: 42,
              reasoning: 7,
              cache: { read: 3, write: 2 },
            },
            0.001,
          ),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.tokenUsage).toEqual({
          prompt: 10,
          completion: 20,
          total: 42,
          cached: 3,
          completionDetails: {
            reasoning: 7,
            cacheReadInputTokens: 3,
            cacheCreationInputTokens: 2,
          },
        });
      });

      it('should fall back to the v1 nested request shape when v2 is unavailable', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);

        const provider = new OpenCodeSDKProvider({
          config: {
            working_dir: '/test/dir',
            permission: {
              bash: 'allow',
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockSessionCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.objectContaining({
              title: expect.stringMatching(/^promptfoo-\d+$/),
            }),
            query: {
              directory: '/test/dir',
            },
          }),
        );
        expect(mockCreateOpencode).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({
              tools: {
                '*': false,
                glob: true,
                grep: true,
                list: true,
                read: true,
              },
              permission: { bash: 'allow' },
            }),
          }),
        );
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            path: {
              id: 'test-session-123',
              sessionID: 'test-session-123',
            },
            query: {
              directory: '/test/dir',
            },
            body: expect.objectContaining({
              parts: [{ type: 'text', text: 'Test prompt' }],
            }),
          }),
        );
        const promptBody = mockSessionPrompt.mock.calls[0][0].body;
        expect(promptBody).not.toHaveProperty('tools');
        expect(promptBody).not.toHaveProperty('permission');
        expect(mockSessionDelete).toHaveBeenCalledWith(
          expect.objectContaining({
            path: {
              id: 'test-session-123',
              sessionID: 'test-session-123',
            },
            query: {
              directory: '/test/dir',
            },
          }),
        );
      });

      it('applies static v1 permission policy through the locally started server', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const provider = new OpenCodeSDKProvider({
          config: {
            working_dir: '/test/dir',
            tools: { write: true, bash: true },
            permission: { edit: 'deny', bash: 'deny' },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockCreateOpencode).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({
              tools: {
                '*': false,
                glob: true,
                grep: true,
                list: true,
                read: true,
                bash: true,
                edit: true,
              },
              permission: { edit: 'deny', bash: 'deny' },
            }),
          }),
        );
        expect(mockSessionPrompt.mock.calls[0][0].body).toEqual({
          parts: [{ type: 'text', text: 'Test prompt' }],
        });
      });

      it('atomically reapplies a complete v1 tools policy on persisted sessions', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const provider = new OpenCodeSDKProvider({
          config: { persist_sessions: true, tools: { bash: true } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('First prompt');
        await provider.callApi('Second prompt');

        expect(mockSessionCreate).toHaveBeenCalledTimes(1);
        expect(mockSessionPrompt.mock.calls.map(([parameters]) => parameters.body.tools)).toEqual([
          { '*': false, bash: true },
          { '*': false, bash: true },
        ]);
      });

      it('applies v1 explicit-session tools atomically on each prompt', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const firstPrompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
        mockSessionPrompt
          .mockImplementationOnce(() => firstPrompt.promise)
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Second' }]));
        const provider = new OpenCodeSDKProvider({
          config: { session_id: 'shared-v1', tools: { bash: true } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const firstCall = provider.callApi('First');
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledTimes(1));
        const secondCall = provider.callApi('Second');
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);

        firstPrompt.resolve(createMockPromptResponse([{ type: 'text', text: 'First' }]));
        await firstCall;
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledTimes(2));
        await secondCall;

        expect(mockSessionPrompt.mock.calls.map(([parameters]) => parameters.body.tools)).toEqual([
          { '*': false, bash: true },
          { '*': false, bash: true },
        ]);
      });

      it('normalizes apply_patch in custom-agent tools on v1', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const provider = new OpenCodeSDKProvider({
          config: {
            custom_agent: {
              description: 'patch reviewer',
              tools: { apply_patch: true },
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockCreateOpencode).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({
              agent: {
                custom: expect.objectContaining({ tools: { edit: true } }),
              },
            }),
          }),
        );
        expect(mockSessionPrompt.mock.calls[0][0].body.tools).toEqual({
          '*': false,
          edit: true,
        });
      });

      it('rejects v1 explicit-session pattern permissions before prompting', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const provider = new OpenCodeSDKProvider({
          config: { session_id: 'shared-v1', permission: { bash: 'deny' } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.error).toMatch(
          /supports permission rules only.*sessions started by Promptfoo/,
        );
        expect(mockSessionPrompt).not.toHaveBeenCalled();
      });

      it('rejects a v1 prompt-level policy before starting or poisoning the server', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const provider = new OpenCodeSDKProvider({
          config: { permission: { bash: 'deny' } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const rejected = await provider.callApi('Override', {
          prompt: {
            raw: 'Override',
            label: 'override',
            config: { permission: { bash: 'allow' } },
          },
          vars: {},
        });

        expect(rejected.error).toMatch(/provider-level configuration/);
        expect(mockCreateOpencode).not.toHaveBeenCalled();

        const accepted = await provider.callApi('Base policy');
        expect(accepted.output).toBe('Test response');
        expect(mockCreateOpencode).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({ permission: { bash: 'deny' } }),
          }),
        );
      });

      it('allows static v1 permissions on provider-owned persisted sessions', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        const provider = new OpenCodeSDKProvider({
          config: { persist_sessions: true, permission: { bash: 'deny' } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('First');
        await provider.callApi('Second');

        expect(mockSessionCreate).toHaveBeenCalledTimes(1);
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
        expect(mockSessionPrompt.mock.calls[0][0].body).not.toHaveProperty('tools');
      });

      it('should handle multiple text parts in response', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([
            { type: 'text', text: 'Part 1' },
            { type: 'tool', text: undefined },
            { type: 'text', text: 'Part 2' },
          ]),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Part 1\nPart 2');
      });

      it('should normalize first-class skill tool parts into skillCalls metadata', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([createSkillPart(), { type: 'text', text: 'Skill applied.' }]),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Use the review-standards skill');

        expect(result.metadata?.skillCalls).toEqual([
          {
            name: 'review-standards',
            input: { name: 'review-standards' },
            path: path.join('/repo/.agents/skills/review-standards', 'SKILL.md'),
            source: 'tool',
          },
        ]);
      });

      it('should retain failed skill tool attempts as errored skillCalls', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([
            {
              type: 'tool',
              tool: 'skill',
              state: {
                status: 'error',
                input: { name: 'missing-skill' },
              },
            },
          ]),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Use the missing skill');

        expect(result.metadata?.skillCalls).toEqual([
          {
            name: 'missing-skill',
            input: { name: 'missing-skill' },
            source: 'tool',
            is_error: true,
          },
        ]);
      });

      it('should capture skill calls from intermediate turns via session history', async () => {
        // The skill tool is invoked in turn 1; the final response (turn 2) has only
        // a text part. Without fetching the full session history, deriveSkillCalls
        // would see no tool parts and return [] — causing skill-used assertions to fail.
        // parentID on the assistant message anchors the slice to the user message
        // that triggered this prompt, so only the relevant turns are inspected.
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('All done.', createCurrentAssistantAnchor()),
        );
        // Session messages use { info: { id }, parts } structure (matching the real API)
        mockSessionMessages.mockResolvedValue([
          // Message from a PREVIOUS prompt — must not bleed into this evaluation
          {
            info: { id: 'user-msg-0', role: 'user' },
            parts: [{ type: 'text', text: 'Previous prompt' }],
          },
          createOldSkillMessage(),
          // Messages belonging to THIS prompt (anchor: user-msg-1)
          {
            info: { id: 'user-msg-1', role: 'user' },
            parts: [{ type: 'text', text: 'Apply the code standards skill' }],
          },
          {
            info: { id: 'intermediate-msg-1', role: 'assistant' },
            parts: [
              {
                type: 'tool',
                tool: 'skill',
                state: {
                  status: 'completed',
                  input: { name: 'code-standards' },
                  metadata: {
                    name: 'code-standards',
                    dir: '/repo/.agents/skills/code-standards',
                  },
                },
              },
            ],
          },
          createConversationMessage('assistant-msg-1', 'assistant', 'All done.'),
        ]);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Apply the code standards skill');

        // Only the skill from THIS prompt's turns must appear — not old-skill
        expect(result.metadata?.skillCalls).toEqual([
          {
            name: 'code-standards',
            input: { name: 'code-standards' },
            path: path.join('/repo/.agents/skills/code-standards', 'SKILL.md'),
            source: 'tool',
          },
        ]);
      });

      it('should not include messages from a concurrent prompt on the same session', async () => {
        // If another prompt fires on the same persistent session while session.messages
        // is in flight, messages after the current assistant message must be excluded.
        // The end anchor (assistantMessage.id) bounds the slice from above.
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('Done.', createCurrentAssistantAnchor()),
        );
        mockSessionMessages.mockResolvedValue([
          createConversationMessage('user-msg-1', 'user', 'Current prompt'),
          {
            info: { id: 'assistant-msg-1', role: 'assistant' },
            parts: [{ type: 'text', text: 'Done.' }],
          },
          // Messages from a CONCURRENT prompt — must not be included
          {
            info: { id: 'user-msg-2', role: 'user' },
            parts: [{ type: 'text', text: 'Concurrent prompt' }],
          },
          {
            info: { id: 'concurrent-intermediate', role: 'assistant' },
            parts: [
              createSkillPart('other-skill', 'other-skill', '/repo/.agents/skills/other-skill'),
            ],
          },
        ]);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Current prompt');

        // other-skill from the concurrent prompt must not appear
        expect(result.metadata?.skillCalls).toBeUndefined();
      });

      it('should fall back to final response parts when session.messages fails', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([createSkillPart(), { type: 'text', text: 'Done.' }]),
        );
        mockSessionMessages.mockRejectedValue(new Error('messages endpoint unavailable'));

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Use skill');

        // The fetch was attempted and failed
        expect(mockSessionMessages).toHaveBeenCalledTimes(1);
        // Graceful degradation: skill in final parts is still captured
        expect(result.metadata?.skillCalls).toEqual([
          {
            name: 'review-standards',
            input: { name: 'review-standards' },
            path: path.join('/repo/.agents/skills/review-standards', 'SKILL.md'),
            source: 'tool',
          },
        ]);
      });

      it('should fall back to final response parts when the parent message is missing from history', async () => {
        // A truncated/paginated history (or a server that does not echo the
        // parent user message) must not cause the whole session history to be
        // attributed to this prompt — that would resurrect cross-prompt bleed.
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('Done.', {
            id: 'assistant-msg-9',
            parentID: 'user-msg-9',
          }),
        );
        // History from earlier prompts only; user-msg-9 is absent
        mockSessionMessages.mockResolvedValue([
          createOldSkillMessage(),
          {
            info: { id: 'assistant-msg-9', role: 'assistant' },
            parts: [{ type: 'text', text: 'Done.' }],
          },
        ]);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Current prompt');

        // old-skill from the unanchored history must not be attributed
        expect(result.metadata?.skillCalls).toBeUndefined();
      });

      it('should not attribute later skill calls when the assistant end anchor is missing from history', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('Done.', createCurrentAssistantAnchor()),
        );
        mockSessionMessages.mockResolvedValue([
          createConversationMessage('user-msg-1', 'user', 'Current prompt'),
          {
            info: { id: 'concurrent-assistant', role: 'assistant' },
            parts: [
              createSkillPart('other-skill', 'other-skill', '/repo/.agents/skills/other-skill'),
            ],
          },
        ]);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Current prompt');

        expect(mockSessionMessages).toHaveBeenCalledTimes(1);
        expect(result.metadata?.skillCalls).toBeUndefined();
      });

      it('should skip the history fetch when the response has no assistant end anchor', async () => {
        const promptResponse = createMockPromptResponse([{ type: 'text', text: 'Done.' }]);
        (promptResponse.data.info as Record<string, unknown>).parentID = 'user-msg-1';
        delete (promptResponse.data.info as Record<string, unknown>).id;
        mockSessionPrompt.mockResolvedValue(promptResponse);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Current prompt');

        expect(mockSessionMessages).not.toHaveBeenCalled();
        expect(result.metadata?.skillCalls).toBeUndefined();
      });

      it('should skip the history fetch when the response has no parentID anchor', async () => {
        const promptResponse = createMockPromptResponse([{ type: 'text', text: 'Done.' }]);
        delete (promptResponse.data.info as Record<string, unknown>).parentID;
        mockSessionPrompt.mockResolvedValue(promptResponse);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Current prompt');

        expect(mockSessionMessages).not.toHaveBeenCalled();
        expect(result.metadata?.skillCalls).toBeUndefined();
      });

      it('should skip session.messages fetch when skill tool is disabled', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { tools: { skill: false } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider.callApi('Do something without skills');

        expect(mockSessionMessages).not.toHaveBeenCalled();
      });

      it('should fetch session history when skill is allowed through the permission config', async () => {
        // The tool policy denies everything by default via the `*` wildcard, but
        // permission rules are applied after it and win on a last-match basis.
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('All done.', createCurrentAssistantAnchor()),
        );
        mockSessionMessages.mockResolvedValue([
          createConversationMessage('user-msg-1', 'user', 'Use the skill'),
          createIntermediateSkillMessage(),
          createConversationMessage('assistant-msg-1', 'assistant', 'All done.'),
        ]);

        const provider = new OpenCodeSDKProvider({
          config: { permission: { skill: 'allow' } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the skill');

        expect(mockSessionMessages).toHaveBeenCalledTimes(1);
        expect(result.metadata?.skillCalls).toEqual([
          { name: 'code-standards', input: { name: 'code-standards' }, source: 'tool' },
        ]);
      });

      it('should fetch session history when a patterned policy allows some skills', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('All done.', createCurrentAssistantAnchor()),
        );
        mockSessionMessages.mockResolvedValue([
          {
            info: { id: 'user-msg-1', role: 'user' },
            parts: [{ type: 'text', text: 'Use the code standards skill' }],
          },
          createIntermediateSkillMessage(),
          createConversationMessage('assistant-msg-1', 'assistant', 'All done.'),
        ]);

        const provider = new OpenCodeSDKProvider({
          config: {
            permission: {
              skill: {
                '*': 'allow',
                'blocked-skill': 'deny',
              },
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the code standards skill');

        expect(mockSessionMessages).toHaveBeenCalledTimes(1);
        expect(result.metadata?.skillCalls).toEqual([
          { name: 'code-standards', input: { name: 'code-standards' }, source: 'tool' },
        ]);
      });

      it.each([
        [{ '*': 'allow', skill: 'deny' }, false],
        [{ skill: { 'code-standards': 'allow', '*': 'deny' } }, false],
        [{ skill: 'deny', '*': 'allow' }, true],
      ] as const)(
        'applies last-match-wins to %j before fetching skill history',
        async (permission, fetched) => {
          mockSessionPrompt.mockResolvedValue(
            createMockPromptResponseWithAnchors('All done.', {
              id: 'assistant-msg-1',
              parentID: 'user-msg-1',
            }),
          );
          const provider = new OpenCodeSDKProvider({
            config: { permission },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Use a skill');

          expect(mockSessionMessages).toHaveBeenCalledTimes(fetched ? 1 : 0);
        },
      );

      it('should skip session.messages fetch when tools config is omitted (skill disabled by default)', async () => {
        // The default tool policy denies every tool through the `*` wildcard, so
        // no skill parts can exist and the fetch must be skipped.
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Do something with default tools');

        expect(mockSessionMessages).not.toHaveBeenCalled();
        expect(result.output).toBe('Test response');
      });

      it('should not fetch session history when the call is aborted during the prompt', async () => {
        const controller = new AbortController();
        mockSessionPrompt.mockImplementation(async () => {
          controller.abort();
          return createMockPromptResponse([{ type: 'text', text: 'Late response' }]);
        });

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Do something', undefined, {
          abortSignal: controller.signal,
        });

        expect(result.error).toBe('OpenCode SDK call aborted');
        expect(mockSessionMessages).not.toHaveBeenCalled();
      });

      it('should forward the abort signal to session.messages and honor aborts during the fetch', async () => {
        const controller = new AbortController();
        mockSessionMessages.mockImplementation(async () => {
          controller.abort();
          return [];
        });

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Do something', undefined, {
          abortSignal: controller.signal,
        });

        // The v2 client takes the fetch options (including the signal) as a
        // second argument, so a timeout can cancel the in-flight history fetch.
        expect(mockSessionMessages).toHaveBeenCalledWith(
          expect.objectContaining({ sessionID: 'test-session-123' }),
          { signal: controller.signal },
        );
        // An abort that fires while the history fetch is in flight must not
        // produce (or cache) a successful response.
        expect(result.error).toBe('OpenCode SDK call aborted');
        expect(result.output).toBeUndefined();
        expect(mockSessionAbort).not.toHaveBeenCalled();
      });

      it('should use the v1 nested request shape for the history fetch when v2 is unavailable', async () => {
        const { importModule } = await import('../../src/esm');
        vi.mocked(importModule).mockImplementation(importV1Sdk);
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('All done.', createCurrentAssistantAnchor()),
        );
        mockSessionMessages.mockResolvedValue([
          createConversationMessage('user-msg-1', 'user', 'Use the skill'),
          createIntermediateSkillMessage(),
          createConversationMessage('assistant-msg-1', 'assistant', 'All done.'),
        ]);

        const provider = new OpenCodeSDKProvider(createSkillEnabledOptions());
        const result = await provider.callApi('Use the skill');

        expect(mockSessionMessages).toHaveBeenCalledWith({
          path: { id: 'test-session-123', sessionID: 'test-session-123' },
          query: undefined,
        });
        expect(result.metadata?.skillCalls).toEqual([
          { name: 'code-standards', input: { name: 'code-standards' }, source: 'tool' },
        ]);
      });

      it('should handle SDK exceptions', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt.mockRejectedValue(new Error('Network error'));

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.error).toBe('Error calling OpenCode SDK: Network error');
        expect(errorSpy).toHaveBeenCalled();

        errorSpy.mockRestore();
      });

      it('should handle empty parts in response', async () => {
        mockSessionPrompt.mockResolvedValue(createMockPromptResponse([], { input: 5, output: 10 }));

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('');
      });

      it('should prefer structured payloads for json_schema output', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse(
            [{ type: 'text', text: '```json\n{"language":"python"}\n```' }],
            { input: 5, output: 10 },
            0.0005,
            { language: 'python', task: 'Generate Fibonacci output' },
          ),
        );

        const provider = new OpenCodeSDKProvider(createStructuredTaskOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('{"language":"python","task":"Generate Fibonacci output"}');
      });

      it('should normalize fenced json text when structured payload is missing', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse(
            [
              {
                type: 'text',
                text: '```json\n{\n  "language": "python",\n  "task": "Generate Fibonacci output"\n}\n```',
              },
            ],
            { input: 5, output: 10 },
            0.0005,
          ),
        );

        const provider = new OpenCodeSDKProvider(createStructuredTaskOptions());
        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('{"language":"python","task":"Generate Fibonacci output"}');
      });
    });

    describe('working directory', () => {
      it('should use temp directory when no working_dir specified', async () => {
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('Test prompt');

        expect(tempDirSpy).toHaveBeenCalledWith(expect.stringContaining('promptfoo-opencode-sdk-'));
        expect(rmSpy).toHaveBeenCalledWith('/tmp/test-temp-dir', {
          recursive: true,
          force: true,
        });
      });

      it('should use specified working_dir', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { working_dir: '/custom/dir' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider.callApi('Test prompt');

        expect(tempDirSpy).not.toHaveBeenCalled();
        expect(statSyncSpy).toHaveBeenCalledWith('/custom/dir');
        expect(mockSessionCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            directory: '/custom/dir',
          }),
        );
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            directory: '/custom/dir',
          }),
        );
      });

      it('should resolve relative working_dir from cliState.basePath', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { working_dir: './workspace' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider.callApi('Test prompt');

        const resolvedWorkingDir = path.resolve('/test/basePath', 'workspace');
        expect(statSyncSpy).toHaveBeenCalledWith(resolvedWorkingDir);
        expect(mockSessionCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            directory: resolvedWorkingDir,
          }),
        );
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            directory: resolvedWorkingDir,
          }),
        );
      });

      it('should throw error for non-existent working_dir', async () => {
        statSyncSpy.mockImplementation(() => {
          throw new Error('ENOENT');
        });

        const provider = new OpenCodeSDKProvider({
          config: { working_dir: '/nonexistent' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt')).rejects.toThrow(
          /Working directory \/nonexistent .* does not exist/,
        );
      });

      it('should throw error if working_dir is not a directory', async () => {
        statSyncSpy.mockReturnValue({
          isDirectory: () => false,
          mtimeMs: 1234567890,
        } as fs.Stats);

        const provider = new OpenCodeSDKProvider({
          config: { working_dir: '/some/file.txt' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt')).rejects.toThrow(
          /Working directory \/some\/file.txt .* is not a directory/,
        );
      });
    });

    describe('session management', () => {
      it('should create new session for each call by default', async () => {
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        await provider.callApi('Prompt 1');
        await provider.callApi('Prompt 2');

        expect(mockSessionCreate).toHaveBeenCalledTimes(2);
      });

      it('should share one client initialization across concurrent first calls', async () => {
        const initialization = createDeferred<{
          client: Record<string, unknown>;
          server: { url: string; close: typeof mockServerClose };
        }>();
        mockCreateOpencode.mockReturnValue(initialization.promise);
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        const firstCall = provider.callApi('First');
        const secondCall = provider.callApi('Second');
        await vi.waitFor(() => expect(mockCreateOpencode).toHaveBeenCalledTimes(1));

        initialization.resolve({
          client: {
            session: {
              create: mockSessionCreate,
              prompt: mockSessionPrompt,
              messages: mockSessionMessages,
              delete: mockSessionDelete,
              list: mockSessionList,
              abort: mockSessionAbort,
            },
          },
          server: { url: 'http://127.0.0.1:4096', close: mockServerClose },
        });

        await expect(Promise.all([firstCall, secondCall])).resolves.toHaveLength(2);
        expect(mockCreateOpencode).toHaveBeenCalledTimes(1);
      });

      it('should resume session when session_id provided', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { session_id: 'existing-session' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockSessionCreate).not.toHaveBeenCalled();
        // session.prompt is called with the provided session ID
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'existing-session',
            tools: { '*': false },
          }),
        );
      });

      it('should reject v2 session resumes that try to rebind permissions', async () => {
        const provider = new OpenCodeSDKProvider({
          config: {
            session_id: 'existing-session',
            permission: { bash: 'deny' },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt')).resolves.toEqual({
          error:
            'Error calling OpenCode SDK: OpenCode SDK v2 explicit session_id resumes cannot safely rebind permission rules; create a new session to change permission.',
        });
        expect(mockCreateOpencode).not.toHaveBeenCalled();
        expect(mockSessionPrompt).not.toHaveBeenCalled();
      });

      it.each([false, true])(
        'should reapply v2 tool policy when resuming a session with bash=%s',
        async (bash) => {
          const provider = new OpenCodeSDKProvider({
            config: {
              session_id: 'existing-session',
              tools: { bash },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          const result = await provider.callApi('Test prompt');

          expect(result.output).toBe('Test response');
          expect(mockSessionCreate).not.toHaveBeenCalled();
          expect(mockSessionPrompt).toHaveBeenCalledWith(
            expect.objectContaining({
              sessionID: 'existing-session',
              tools: { '*': false, bash },
            }),
          );
        },
      );

      it('should reapply custom-agent tool policy when resuming a v2 session', async () => {
        const provider = new OpenCodeSDKProvider({
          config: {
            session_id: 'existing-session',
            custom_agent: { description: 'restricted agent', tools: { bash: true } },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Test response');
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'existing-session',
            tools: { '*': false, bash: true },
          }),
        );
      });

      it.each([
        {
          tools: { bash: true },
          customTools: { '*': false },
          expected: [
            ['bash', true],
            ['*', false],
          ],
        },
        {
          tools: { bash: false },
          customTools: { '*': true },
          expected: [
            ['bash', false],
            ['*', true],
          ],
        },
      ])(
        'should preserve custom-agent-last tool ordering when resuming %#',
        async ({ tools, customTools, expected }) => {
          const provider = new OpenCodeSDKProvider({
            config: {
              session_id: 'existing-session',
              tools,
              custom_agent: { description: 'ordered policy', tools: customTools },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt');

          expect(Object.entries(mockSessionPrompt.mock.calls[0][0].tools)).toEqual(expected);
        },
      );

      it.each([
        {
          tools: { '*': false },
          expected: [
            ['*', false],
            ['glob', true],
            ['grep', true],
            ['list', true],
            ['read', true],
          ],
        },
        {
          tools: { read: false, '*': true },
          expected: [
            ['*', true],
            ['glob', true],
            ['grep', true],
            ['list', true],
            ['read', false],
          ],
        },
      ])(
        'should preserve new-session default and top-level ordering when resuming %#',
        async ({ tools, expected }) => {
          const provider = new OpenCodeSDKProvider({
            config: {
              session_id: 'existing-session',
              working_dir: '/test/dir',
              tools,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt');

          expect(Object.entries(mockSessionPrompt.mock.calls[0][0].tools)).toEqual(expected);
        },
      );

      it('should reject v2 session resumes with custom-agent permission policy', async () => {
        const provider = new OpenCodeSDKProvider({
          config: {
            session_id: 'existing-session',
            custom_agent: {
              description: 'restricted agent',
              permission: { bash: 'deny' },
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.error).toMatch(/cannot safely rebind/);
        expect(mockSessionPrompt).not.toHaveBeenCalled();
      });

      it.each([{ permission: {} }, { tools: {} }])(
        'should apply defaults to v2 session resumes with empty policy %#',
        async (emptyPolicy) => {
          const provider = new OpenCodeSDKProvider({
            config: {
              session_id: 'existing-session',
              ...emptyPolicy,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt');

          expect(mockSessionPrompt).toHaveBeenCalledWith(
            expect.objectContaining({
              sessionID: 'existing-session',
              tools: { '*': false },
            }),
          );
        },
      );

      it('should reapply read-only defaults when resuming a v2 session', async () => {
        const provider = new OpenCodeSDKProvider({
          config: {
            session_id: 'existing-session',
            working_dir: '/test/dir',
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'existing-session',
            tools: {
              '*': false,
              glob: true,
              grep: true,
              list: true,
              read: true,
            },
          }),
        );
      });

      it('should reapply defaults when resuming through a remote v2 client', async () => {
        const provider = new OpenCodeSDKProvider({
          config: {
            baseUrl: 'https://opencode.example.test',
            session_id: 'existing-session',
          },
        });

        await provider.callApi('Test prompt');

        expect(mockCreateOpencodeClient).toHaveBeenCalledWith({
          baseUrl: 'https://opencode.example.test',
        });
        expect(mockSessionCreate).not.toHaveBeenCalled();
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'existing-session',
            tools: { '*': false },
          }),
          { signal: expect.any(AbortSignal) },
        );
      });

      it.each([
        [] as any,
        null as any,
        false as any,
        { bash: 42 } as any,
        { bash: [] } as any,
        { bash: { '*': 'permit' } } as any,
      ])('should reject malformed permission config before resuming %#', async (permission) => {
        const provider = new OpenCodeSDKProvider({
          config: { session_id: 'existing-session', permission },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.error).toMatch(/OpenCode permission/);
        expect(mockSessionCreate).not.toHaveBeenCalled();
        expect(mockSessionPrompt).not.toHaveBeenCalled();
      });

      it.each([
        { tools: { bash: 'yes' } } as any,
        { permission: { bash: { '*': 'permit' } } } as any,
      ])(
        'should reject malformed custom-agent policy before loading a client %#',
        async (policy) => {
          const provider = new OpenCodeSDKProvider({
            config: {
              custom_agent: { description: 'bad policy', ...policy },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          const result = await provider.callApi('Test prompt');

          expect(result.error).toMatch(/OpenCode (tools|permission)/);
          expect(mockCreateOpencode).not.toHaveBeenCalled();
          expect(mockCreateOpencodeClient).not.toHaveBeenCalled();
          expect(mockSessionPrompt).not.toHaveBeenCalled();
        },
      );

      it('should reuse session when persist_sessions is true without cache', async () => {
        const provider = new OpenCodeSDKProvider(createPersistentSessionOptions());

        await provider.callApi('Same prompt');
        await provider.callApi('Same prompt');

        expect(mockSessionCreate).toHaveBeenCalledTimes(1);
      });

      it('should create one persisted session for concurrent calls and serialize prompts', async () => {
        const firstPrompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
        mockSessionPrompt
          .mockImplementationOnce(() => firstPrompt.promise)
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Second' }]));
        const provider = new OpenCodeSDKProvider(createPersistentSessionOptions());

        const firstCall = provider.callApi('First');
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledTimes(1));
        const secondCall = provider.callApi('Second');
        await new Promise<void>((resolve) => queueMicrotask(resolve));

        expect(mockSessionCreate).toHaveBeenCalledTimes(1);
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);

        firstPrompt.resolve(createMockPromptResponse([{ type: 'text', text: 'First' }]));
        await expect(firstCall).resolves.toMatchObject({ output: 'First' });
        await expect(secondCall).resolves.toMatchObject({ output: 'Second' });
        expect(mockSessionCreate).toHaveBeenCalledTimes(1);
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should abort while waiting for a serialized persisted session', async () => {
        const firstPrompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
        mockSessionPrompt.mockImplementationOnce(() => firstPrompt.promise);
        const provider = new OpenCodeSDKProvider(createPersistentSessionOptions());

        const firstCall = provider.callApi('First');
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledTimes(1));
        const firstQueue = Array.from((provider as any).sessionQueues.values())[0];
        const abortController = new AbortController();
        const secondCall = provider.callApi('Second', undefined, {
          abortSignal: abortController.signal,
        });
        await vi.waitFor(() => {
          expect(Array.from((provider as any).sessionQueues.values())[0]).not.toBe(firstQueue);
        });
        abortController.abort();

        await expect(secondCall).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);

        const thirdCall = provider.callApi('Third');
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);

        firstPrompt.resolve(createMockPromptResponse([{ type: 'text', text: 'First' }]));
        await expect(firstCall).resolves.toMatchObject({ output: 'First' });
        await expect(thirdCall).resolves.toMatchObject({ output: 'Test response' });
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should delete non-persistent sessions after each call', async () => {
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        await provider.callApi('Test prompt');

        expect(mockSessionDelete).toHaveBeenCalledWith(
          { sessionID: 'test-session-123' },
          { signal: expect.any(AbortSignal) },
        );
      });

      it('should swallow delete errors for non-persistent sessions', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
        mockSessionDelete.mockRejectedValue(new Error('delete failed'));

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Test response');
        expect(debugSpy).toHaveBeenCalledWith('Failed to delete OpenCode session', {
          error: 'delete failed',
        });

        debugSpy.mockRestore();
      });
    });

    describe('abort handling', () => {
      it('should return error when aborted before start', async () => {
        const abortController = new AbortController();
        abortController.abort();

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        const result = await provider.callApi('Test prompt', undefined, {
          abortSignal: abortController.signal,
        });

        expect(result.error).toBe('OpenCode SDK call aborted before it started');
        expect(mockSessionCreate).not.toHaveBeenCalled();
      });

      it('should handle AbortError during call', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const abortError = new Error('Aborted');
        abortError.name = 'AbortError';
        mockSessionPrompt.mockRejectedValue(abortError);

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        const result = await provider.callApi('Test prompt');

        expect(result.error).toBe('OpenCode SDK call aborted');
        expect(warnSpy).toHaveBeenCalledWith('OpenCode SDK call aborted');

        warnSpy.mockRestore();
      });
    });

    describe('caching', () => {
      beforeEach(async () => {
        await enableCache();
      });

      afterEach(async () => {
        await disableCache();
      });

      it('should cache responses', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse(
            [{ type: 'text', text: 'Cached response' }],
            { input: 5, output: 10 },
            0.0005,
          ),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        // First call
        const result1 = await provider.callApi('Test prompt');
        expect(result1.output).toBe('Cached response');

        // Second call should be cached
        const result2 = await provider.callApi('Test prompt');
        expect(result2.output).toBe('Cached response');

        // Only one actual API call
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);
      });

      it('should not share cached responses across credential identities', async () => {
        mockSessionPrompt
          .mockResolvedValueOnce(
            createMockPromptResponse([{ type: 'text', text: 'Credential A response' }]),
          )
          .mockResolvedValueOnce(
            createMockPromptResponse([{ type: 'text', text: 'Credential B response' }]),
          );
        const providerA = new OpenCodeSDKProvider({
          config: { provider_id: 'anthropic' },
          env: { ANTHROPIC_API_KEY: 'credential-a' },
        });
        const providerB = new OpenCodeSDKProvider({
          config: { provider_id: 'anthropic' },
          env: { ANTHROPIC_API_KEY: 'credential-b' },
        });

        expect((await providerA.callApi('Same prompt')).output).toBe('Credential A response');
        expect((await providerB.callApi('Same prompt')).output).toBe('Credential B response');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should not share cached responses across ambient AWS account identities', async () => {
        try {
          mockSessionPrompt
            .mockResolvedValueOnce(
              createMockPromptResponse([{ type: 'text', text: 'AWS account A' }]),
            )
            .mockResolvedValueOnce(
              createMockPromptResponse([{ type: 'text', text: 'AWS account B' }]),
            );
          vi.stubEnv('AWS_ACCESS_KEY_ID', 'account-a');
          vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-a');
          const providerA = new OpenCodeSDKProvider({
            config: { provider_id: 'amazon-bedrock' },
          });
          expect((await providerA.callApi('Same Bedrock prompt')).output).toBe('AWS account A');

          vi.stubEnv('AWS_ACCESS_KEY_ID', 'account-b');
          vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-b');
          const providerB = new OpenCodeSDKProvider({
            config: { provider_id: 'amazon-bedrock' },
          });
          expect((await providerB.callApi('Same Bedrock prompt')).output).toBe('AWS account B');
          expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it('should isolate cached responses across provider instances with the same credential', async () => {
        mockSessionPrompt
          .mockResolvedValueOnce(
            createMockPromptResponse([{ type: 'text', text: 'First provider response' }]),
          )
          .mockResolvedValueOnce(
            createMockPromptResponse([{ type: 'text', text: 'Second provider response' }]),
          );
        const options = {
          config: { provider_id: 'anthropic' },
          env: { ANTHROPIC_API_KEY: 'shared-credential' },
        };
        const providerA = new OpenCodeSDKProvider(options);
        const providerB = new OpenCodeSDKProvider(options);

        expect((await providerA.callApi('Shared credential prompt')).output).toBe(
          'First provider response',
        );
        expect((await providerB.callApi('Shared credential prompt')).output).toBe(
          'Second provider response',
        );
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should partition cached responses by remote OpenCode server', async () => {
        mockSessionPrompt
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Server A' }]))
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Server B' }]));
        const providerA = new OpenCodeSDKProvider({
          config: { baseUrl: 'https://opencode-a.example.test' },
        });
        const providerB = new OpenCodeSDKProvider({
          config: { baseUrl: 'https://opencode-b.example.test' },
        });

        expect((await providerA.callApi('Same prompt')).output).toBe('Server A');
        expect((await providerB.callApi('Same prompt')).output).toBe('Server B');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it.each([
        'https://user:password@opencode.example.test',
        'https://opencode.example.test?access_token=secret',
      ])('should bypass caching for credential-bearing baseUrl %s', async (baseUrl) => {
        mockSessionPrompt
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'First' }]))
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Second' }]));
        const provider = new OpenCodeSDKProvider({ config: { baseUrl } });

        expect((await provider.callApi('Same prompt')).output).toBe('First');
        expect((await provider.callApi('Same prompt')).output).toBe('Second');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should disable caching when MCP is configured', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([{ type: 'text', text: 'Response' }]),
        );

        const provider = new OpenCodeSDKProvider({
          config: {
            mcp: createWeatherMcpConfig(),
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        // Both calls should hit the API since caching is disabled with MCP
        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should not cache MCP configurations with positional command arguments', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([{ type: 'text', text: 'Sensitive MCP response' }]),
        );
        const provider = new OpenCodeSDKProvider({
          config: {
            cache_mcp: true,
            mcp: {
              database: {
                type: 'local',
                command: ['database-mcp', 'postgres://user:password@db.example.test/app'],
              },
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');

        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should cache MCP responses when cache_mcp is true', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([{ type: 'text', text: 'MCP cached response' }]),
        );

        const provider = new OpenCodeSDKProvider({
          config: {
            cache_mcp: true,
            mcp: createWeatherMcpConfig(),
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        // First call - should hit the API
        const result1 = await provider.callApi('Test prompt');
        expect(result1.output).toBe('MCP cached response');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);

        // Second call with same prompt - should use cache
        const result2 = await provider.callApi('Test prompt');
        expect(result2.output).toBe('MCP cached response');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);
      });

      it('should produce different cache keys for different MCP configs when cache_mcp is true', async () => {
        mockSessionPrompt
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Response A' }]))
          .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Response B' }]));
        const provider = new OpenCodeSDKProvider({
          config: { cache_mcp: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        const contextFor = (name: string): CallApiContextParams => ({
          prompt: {
            raw: 'Test prompt',
            label: 'Test prompt',
            config: {
              mcp: {
                [name]: {
                  type: 'local',
                  command: [`deterministic-${name}-mcp`],
                },
              },
            },
          },
          vars: {},
        });

        const firstA = await provider.callApi('Test prompt', contextFor('weather'));
        const firstB = await provider.callApi('Test prompt', contextFor('search'));
        const secondA = await provider.callApi('Test prompt', contextFor('weather'));

        expect(firstA.output).toBe('Response A');
        expect(firstB.output).toBe('Response B');
        expect(secondA.output).toBe('Response A');
        expect(secondA.cached).toBe(true);
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should bypass response caching for mutable session_id history', async () => {
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponse([{ type: 'text', text: 'Response from session A' }]),
        );
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponse([{ type: 'text', text: 'Second response from session A' }]),
        );

        const providerForSessionA = new OpenCodeSDKProvider({
          config: { session_id: 'session-A' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const resultFromSessionA = await providerForSessionA.callApi('Test prompt');
        expect(resultFromSessionA.output).toBe('Response from session A');

        const secondResultFromSessionA = await providerForSessionA.callApi('Test prompt');
        expect(secondResultFromSessionA.output).toBe('Second response from session A');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);

        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponse([{ type: 'text', text: 'Response from session B' }]),
        );

        const providerForSessionB = new OpenCodeSDKProvider({
          config: { session_id: 'session-B' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const resultFromSessionB = await providerForSessionB.callApi('Test prompt');
        expect(resultFromSessionB.output).toBe('Response from session B');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(3);
      });

      it('should produce different cache keys for different parent_session_id values', async () => {
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponse([{ type: 'text', text: 'Response from parent A' }]),
        );

        const providerForParentA = new OpenCodeSDKProvider({
          config: { parent_session_id: 'parent-A' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const resultFromParentA = await providerForParentA.callApi('Test prompt');
        expect(resultFromParentA.output).toBe('Response from parent A');

        const cachedResultFromParentA = await providerForParentA.callApi('Test prompt');
        expect(cachedResultFromParentA.output).toBe('Response from parent A');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(1);

        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponse([{ type: 'text', text: 'Response from parent B' }]),
        );

        const providerForParentB = new OpenCodeSDKProvider({
          config: { parent_session_id: 'parent-B' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const resultFromParentB = await providerForParentB.callApi('Test prompt');
        expect(resultFromParentB.output).toBe('Response from parent B');
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('should bust cache when context.bustCache is true', async () => {
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponse([{ type: 'text', text: 'Fresh response' }]),
        );

        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        // First call
        await provider.callApi('Test prompt');

        // Second call with bustCache
        const context: CallApiContextParams = {
          bustCache: true,
          prompt: { raw: 'Test prompt', label: 'test' },
          vars: {},
        };
        await provider.callApi('Test prompt', context);

        // Both calls should hit the API
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });
    });

    describe('config merging', () => {
      it('should merge prompt config with provider config', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { model: 'default-model' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const context: CallApiContextParams = {
          prompt: {
            raw: 'Test',
            label: 'test',
            config: { model: 'prompt-model' },
          },
          vars: {},
        };

        await provider.callApi('Test prompt', context);

        // Prompt config should override provider config
        // The merged config should use 'prompt-model'
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            model: expect.objectContaining({
              modelID: 'prompt-model',
            }),
          }),
        );
      });

      it('should reject per-prompt apiKey overrides before loading a client', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { apiKey: 'provider-key', provider_id: 'openai' },
        });

        await expect(
          provider.callApi('Test prompt', {
            prompt: {
              raw: 'Test prompt',
              label: 'test',
              config: { apiKey: 'different-key' },
            },
            vars: {},
          }),
        ).rejects.toThrow(/apiKey is provider-level configuration/);
        expect(mockCreateOpencode).not.toHaveBeenCalled();
        expect(mockSessionPrompt).not.toHaveBeenCalled();
      });

      it('should reject per-prompt baseUrl overrides before loading a client', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'https://opencode.example.test' },
        });

        await expect(
          provider.callApi('Test prompt', {
            prompt: {
              raw: 'Test prompt',
              label: 'test',
              config: { baseUrl: 'https://other.example.test' },
            },
            vars: {},
          }),
        ).rejects.toThrow(/baseUrl is provider-level configuration/);
        expect(mockCreateOpencodeClient).not.toHaveBeenCalled();
        expect(mockSessionPrompt).not.toHaveBeenCalled();
      });
    });

    describe('model and provider config', () => {
      it('should pass model config to prompt body', async () => {
        const provider = new OpenCodeSDKProvider({
          config: {
            provider_id: 'anthropic',
            model: 'claude-sonnet-4-20250514',
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        // SDK expects model: { providerID, modelID } in the body
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'test-session-123',
            model: {
              providerID: 'anthropic',
              modelID: 'claude-sonnet-4-20250514',
            },
          }),
        );
      });

      it('should work without model config', async () => {
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        await provider.callApi('Test prompt');

        // Should still call prompt without model config
        expect(mockSessionPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionID: 'test-session-123',
            parts: [{ type: 'text', text: 'Test prompt' }],
          }),
        );
      });
    });
  });

  describe('session lifecycle', () => {
    const persistent = (model: string): CallApiContextParams => ({
      vars: {},
      prompt: { raw: 'p', label: 'p', config: { persist_sessions: true, model } },
    });
    const deletedIds = () => mockSessionDelete.mock.calls.map(([params]) => params.sessionID);
    const isolateProcessRegistry = () => {
      const registry = new ProviderRegistry(false);
      vi.spyOn(providerRegistry, 'register').mockImplementation((resource) =>
        registry.register(resource),
      );
      vi.spyOn(providerRegistry, 'unregister').mockImplementation((resource) =>
        registry.unregister(resource),
      );
      return registry;
    };
    const useApiVersion = async (apiVersion: 'v1' | 'v2') => {
      if (apiVersion === 'v2') {
        return;
      }
      const { importModule } = await import('../../src/esm');
      vi.mocked(importModule).mockImplementation(async (modulePath: string) => {
        if (/[/\\]dist[/\\]v2[/\\]/.test(modulePath)) {
          throw new Error('v2 unavailable');
        }
        return {
          createOpencode: mockCreateOpencode,
          createOpencodeClient: mockCreateOpencodeClient,
        };
      });
    };

    beforeEach(() => {
      let created = 0;
      mockSessionCreate.mockImplementation(async () => createMockSessionResponse(`s${created++}`));
    });

    it('closes the server and deletes tracked persistent sessions on explicit cleanup', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      await provider.callApi('Test prompt', persistent('a'));
      await provider.callApi('Test prompt', persistent('b'));

      await Promise.all([provider.cleanup(), provider.cleanup()]);

      expect(mockServerClose).toHaveBeenCalledOnce();
      expect(deletedIds()).toEqual(['s0', 's1']);
    });

    it('keeps persistent sessions resumable when the provider shuts down', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      await provider.callApi('Test prompt', persistent('a'));

      // The server registered itself; evaluation completion and process exit shut it down.
      await providerRegistry.shutdownAll();
      expect(mockServerClose).toHaveBeenCalledOnce();
      expect(mockSessionDelete).not.toHaveBeenCalled();

      // A later call starts a new server and resumes the same session.
      await provider.callApi('Test prompt', persistent('a'));
      expect(mockCreateOpencode).toHaveBeenCalledTimes(2);
      expect(mockSessionCreate).toHaveBeenCalledOnce();
      expect(mockSessionPrompt.mock.calls.map(([params]) => params.sessionID)).toEqual([
        's0',
        's0',
      ]);
    });

    it('keeps persistent sessions when the last evaluation releases the provider', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await providerRegistry.withEvaluation(async () => {
        providerRegistry.cleanupWhenIdle([provider]);
        await provider.callApi('Test prompt', persistent('a'));
      });

      expect(mockServerClose).toHaveBeenCalledOnce();
      expect(mockSessionDelete).not.toHaveBeenCalled();
    });

    it.each(['local', 'remote'] as const)(
      'reconnects to explicitly delete persistent sessions after the %s evaluation releases the provider',
      async (transport) => {
        const provider = new OpenCodeSDKProvider({
          config: transport === 'remote' ? { baseUrl: 'http://remote.test' } : {},
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        const context: CallApiContextParams = {
          vars: {},
          prompt: {
            raw: 'p',
            label: 'p',
            config: { persist_sessions: true, model: 'a', port: 4321 },
          },
        };
        await providerRegistry.withEvaluation(async () => {
          await providerRegistry.cleanupWhenIdle([provider]);
          await provider.callApi('Test prompt', context);
        });
        expect(mockSessionDelete).not.toHaveBeenCalled();

        await provider.cleanup();
        await provider.cleanup();

        expect(deletedIds()).toEqual(['s0']);
        if (transport === 'local') {
          expect(mockCreateOpencode).toHaveBeenCalledTimes(2);
          expect(mockCreateOpencode).toHaveBeenLastCalledWith(
            expect.objectContaining({ port: 4321 }),
          );
          expect(mockServerClose).toHaveBeenCalledTimes(2);
        } else {
          expect(mockCreateOpencodeClient).toHaveBeenCalledTimes(2);
          expect(mockCreateOpencodeClient).toHaveBeenLastCalledWith({
            baseUrl: 'http://remote.test',
          });
          expect(mockServerClose).not.toHaveBeenCalled();
        }
      },
    );

    it('keeps cleanup on the original server when a caller changes the provider URL', async () => {
      const baseUrl = 'http://remote.test';
      const provider = new OpenCodeSDKProvider({ config: { baseUrl } });
      await provider.callApi('Test prompt', persistent('a'));
      await provider.cleanupAfterEvaluation();

      provider.config.baseUrl = 'http://other.test';
      await expect(provider.callApi('Next prompt')).rejects.toThrow(/baseUrl is provider-level/);
      await provider.cleanup();
      expect(mockCreateOpencodeClient.mock.calls.map(([options]) => options.baseUrl)).toEqual([
        baseUrl,
        baseUrl,
      ]);
      expect(deletedIds()).toEqual(['s0']);
    });

    it('retries cleanup failures without reusing sessions marked for deletion', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      await provider.callApi('Test prompt', persistent('a'));
      await provider.callApi('Test prompt', persistent('b'));
      await provider.cleanupAfterEvaluation();

      mockCreateOpencode.mockRejectedValueOnce(new Error('server unavailable'));
      await provider.cleanup();
      expect(mockSessionDelete).not.toHaveBeenCalled();

      mockSessionDelete.mockResolvedValueOnce({ error: { message: 'try again' } });
      await provider.cleanup();
      expect(deletedIds()).toEqual(['s0', 's1']);

      await provider.callApi('New prompt', persistent('a'));
      expect(mockSessionCreate).toHaveBeenCalledTimes(3);
      await provider.cleanup();
      await provider.cleanup();
      expect(deletedIds()).toEqual(['s0', 's1', 's0', 's2']);
    });

    it('keeps a failed server close registered until a later shutdown can close the same server', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      await provider.callApi('Test prompt', persistent('a'));
      mockServerClose.mockImplementationOnce(() => {
        throw new Error('server still running');
      });

      await provider.cleanupAfterEvaluation();
      await provider.callApi('Test prompt', persistent('a'));
      expect(mockCreateOpencode).toHaveBeenCalledOnce();
      expect(mockSessionCreate).toHaveBeenCalledOnce();

      await providerRegistry.shutdownAll();
      await providerRegistry.shutdownAll();
      expect(mockServerClose).toHaveBeenCalledTimes(2);
      expect(mockSessionDelete).not.toHaveBeenCalled();
    });

    it('does not re-arm beforeExit after a failed workspace removal', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      const denied = new Error('EACCES');
      rmSpy.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
      await provider.callApi('Test prompt');
      expect(providerRegistry.has(provider)).toBe(true);

      await providerRegistry.shutdownAll();
      expect(providerRegistry.has(provider)).toBe(false);
      await providerRegistry.shutdownAll();
      expect(rmSpy).toHaveBeenCalledTimes(2);

      await provider.cleanup();
      expect(rmSpy).toHaveBeenCalledTimes(3);
    });

    it('retains a repeatedly failing process close for an explicit retry without spinning', async () => {
      const registry = isolateProcessRegistry();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      await provider.callApi('Test prompt', persistent('a'));
      const fail = () => {
        throw new Error('server still running');
      };
      mockServerClose.mockImplementationOnce(fail).mockImplementationOnce(fail);

      await registry.shutdownForProcess();
      expect(mockServerClose).toHaveBeenCalledTimes(2);
      await provider.shutdownForProcess();
      await provider.shutdownForProcess();
      expect(mockServerClose).toHaveBeenCalledTimes(3);
      expect(mockSessionDelete).not.toHaveBeenCalled();
    });

    it('cancels a pending local server startup through the SDK on process shutdown', async () => {
      const registry = isolateProcessRegistry();
      const started = createDeferred<AbortSignal>();
      mockCreateOpencode.mockImplementationOnce(({ signal }) => {
        started.resolve(signal);
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const provider = new OpenCodeSDKProvider({ config: { timeout: 120_000 } });
      const call = provider.callApi('pending');
      const signal = await started.promise;
      expect(signal.aborted).toBe(false);

      await registry.shutdownForProcess();

      expect(signal.aborted).toBe(true);
      await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
      expect(mockSessionCreate).not.toHaveBeenCalled();
      expect(mockServerClose).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'finishes process shutdown promptly and closes a local server that resolves after cancellation (initial close fails: %s)',
      async (initialCloseFails) => {
        const registry = isolateProcessRegistry();
        const lateClose = vi.fn();
        if (initialCloseFails) {
          lateClose.mockImplementationOnce(() => {
            throw new Error('server still running');
          });
        }
        const lateServer = {
          client: {
            session: {
              create: mockSessionCreate,
              prompt: mockSessionPrompt,
              messages: mockSessionMessages,
              delete: mockSessionDelete,
            },
          },
          server: { url: 'http://late.test', close: lateClose },
        };
        const started = createDeferred<AbortSignal>();
        const startup = createDeferred<typeof lateServer>();
        mockCreateOpencode.mockImplementationOnce(({ signal }) => {
          started.resolve(signal);
          return startup.promise;
        });
        const provider = new OpenCodeSDKProvider();
        const call = provider.callApi('pending');
        const signal = await started.promise;

        await registry.shutdownForProcess();
        await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        expect(signal.aborted).toBe(true);
        expect(lateClose).not.toHaveBeenCalled();

        startup.resolve(lateServer);
        const expectedCalls = initialCloseFails ? 2 : 1;
        await vi.waitFor(() => expect(lateClose).toHaveBeenCalledTimes(expectedCalls));
        await registry.shutdownForProcess();
        expect(lateClose).toHaveBeenCalledTimes(expectedCalls);
        expect(mockSessionCreate).not.toHaveBeenCalled();
      },
    );

    it('forgets only the least recently used lookup and deletes evicted sessions only on explicit cleanup', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      for (let index = 0; index < 100; index++) {
        await provider.callApi('Test prompt', persistent(`m${index}`));
      }
      await provider.callApi('Test prompt', persistent('m0')); // m1 is now least recently used
      await provider.callApi('Test prompt', persistent('m100'));

      expect(mockSessionCreate).toHaveBeenCalledTimes(101);
      expect(mockSessionDelete).not.toHaveBeenCalled();
      await provider.callApi('Test prompt', persistent('m0'));
      expect(mockSessionCreate).toHaveBeenCalledTimes(101);

      await provider.cleanup();
      await provider.cleanup();
      expect(deletedIds()).toHaveLength(101);
      expect(deletedIds()).toContain('s1');
    });

    it('deletes an ephemeral session through its own client after a concurrent shutdown', async () => {
      const prompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
      mockSessionPrompt.mockImplementationOnce(() => prompt.promise);
      const provider = new OpenCodeSDKProvider({ config: { baseUrl: 'http://remote.test' } });

      const call = provider.callApi('Test prompt');
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
      await provider.shutdown();
      prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'Done' }]));

      await expect(call).resolves.toMatchObject({ output: 'Done' });
      expect(deletedIds()).toEqual(['s0']);
    });

    it('retries a temp workspace the running server kept open once the server stops', async () => {
      rmSpy.mockRejectedValueOnce(new Error('EBUSY'));
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await expect(provider.callApi('Test prompt')).resolves.toMatchObject({
        output: 'Test response',
      });
      expect(rmSpy).toHaveBeenCalledOnce();

      await provider.shutdown();
      await provider.shutdown();
      expect(rmSpy).toHaveBeenCalledTimes(2);
      expect(rmSpy).toHaveBeenLastCalledWith('/tmp/test-temp-dir', {
        recursive: true,
        force: true,
      });
    });

    it('registers failed temp cleanup from an ephemeral remote call for a process retry', async () => {
      const registry = isolateProcessRegistry();
      rmSpy.mockRejectedValueOnce(new Error('EBUSY'));
      const provider = new OpenCodeSDKProvider({ config: { baseUrl: 'http://remote.test' } });

      await expect(provider.callApi('remote temp retry')).resolves.toMatchObject({
        output: 'Test response',
      });
      expect(rmSpy).toHaveBeenCalledOnce();
      await registry.shutdownForProcess();

      expect(rmSpy).toHaveBeenCalledTimes(2);
      expect(mockCreateOpencode).not.toHaveBeenCalled();
    });

    it.each([
      ['ephemeral', {}, false],
      ['persistent', { persist_sessions: true }, false],
      ['explicit', { session_id: 'external-session' }, false],
      ['previously cancelled explicit', { session_id: 'external-session' }, true],
    ] as const)(
      'waits for server acknowledgement before process shutdown for a %s remote session',
      async (mode, session, cancelFirst) => {
        const registry = isolateProcessRegistry();
        const started = createDeferred<void>();
        const prompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
        const acknowledgement = createDeferred<{ data: true }>();
        const caller = new AbortController();
        mockSessionPrompt.mockImplementation((_parameters, options) => {
          options.signal.addEventListener(
            'abort',
            () => prompt.reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
          started.resolve();
          return prompt.promise;
        });
        mockSessionAbort.mockReturnValue(acknowledgement.promise);
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'http://remote.test', ...session },
        });
        const call = provider.callApi('pending', undefined, { abortSignal: caller.signal });
        await started.promise;
        if (cancelFirst) {
          caller.abort();
        }
        const completed = vi.fn();
        const shutdown = registry.shutdownForProcess().then(completed);

        await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        expect(mockSessionAbort).toHaveBeenCalledOnce();
        expect(mockSessionAbort.mock.calls[0][1].signal.aborted).toBe(false);
        expect(completed).not.toHaveBeenCalled();
        expect(mockSessionDelete).toHaveBeenCalledTimes(mode === 'ephemeral' ? 1 : 0);
        if (mode === 'ephemeral') {
          const deletionSignal = mockSessionDelete.mock.calls[0][1].signal;
          expect(deletionSignal).not.toBe(mockSessionPrompt.mock.calls[0][1].signal);
          expect(deletionSignal.aborted).toBe(false);
        }

        acknowledgement.resolve({ data: true });
        await shutdown;
        expect(completed).toHaveBeenCalledOnce();
        expect(mockSessionDelete).toHaveBeenCalledTimes(mode === 'ephemeral' ? 1 : 0);
      },
    );

    it('waits for active remote deletion after a fast abort and retries a failed status', async () => {
      const registry = isolateProcessRegistry();
      const started = createDeferred<void>();
      const deleting = createDeferred<void>();
      const deletion = createDeferred<{ response: { status: number } }>();
      mockSessionPrompt.mockImplementation((_parameters, options) => {
        started.resolve();
        return new Promise((_, reject) =>
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          }),
        );
      });
      mockSessionAbort.mockResolvedValue({ data: true });
      mockSessionDelete.mockImplementationOnce(() => {
        deleting.resolve();
        return deletion.promise;
      });
      const provider = new OpenCodeSDKProvider({ config: { baseUrl: 'http://remote.test' } });
      const call = provider.callApi('pending');
      await started.promise;
      const completed = vi.fn();
      const shutdown = registry.shutdownForProcess().then(completed);
      await deleting.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(completed).not.toHaveBeenCalled();
      deletion.resolve({ response: { status: 503 } });
      await shutdown;
      await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
      expect(mockSessionDelete).toHaveBeenCalledOnce();
      await provider.cleanup();
      expect(mockSessionDelete).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['v1', 'remote'],
      ['v2', 'remote'],
      ['v2', 'local'],
    ] as const)(
      'bounds an in-flight %s %s ephemeral deletion when process shutdown starts',
      async (apiVersion, transport) => {
        const registry = isolateProcessRegistry();
        await useApiVersion(apiVersion);
        const deleting = createDeferred<AbortSignal>();
        mockSessionDelete.mockImplementationOnce((parameters, options) => {
          deleting.resolve(options?.signal ?? parameters.signal);
          return new Promise(() => {});
        });
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: transport === 'remote' ? 'http://remote.test' : undefined },
        });
        const call = registry.withProvider(provider, () => provider.callApi('completed prompt'));
        const signal = await deleting.promise;
        vi.useFakeTimers();
        try {
          const completed = vi.fn();
          const shutdown = registry.shutdownForProcess().then(completed);
          await vi.advanceTimersByTimeAsync(1000);
          expect(signal?.aborted).toBe(true);
          await shutdown;
          expect(completed).toHaveBeenCalledOnce();
          await expect(call).resolves.toMatchObject({ output: 'Test response' });
          if (transport === 'remote') {
            await provider.cleanup();
            expect(mockSessionDelete).toHaveBeenCalledTimes(2);
          } else {
            expect(mockServerClose).toHaveBeenCalledOnce();
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each(['v1', 'v2'] as const)(
      'bounds unacknowledged %s process cancellation with a fresh transport',
      async (apiVersion) => {
        const registry = isolateProcessRegistry();
        await useApiVersion(apiVersion);
        const started = createDeferred<void>();
        const prompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
        let promptSignal: AbortSignal | undefined;
        let cleanupSignal: AbortSignal | undefined;
        mockSessionPrompt.mockImplementation((parameters, options) => {
          promptSignal = options?.signal ?? parameters.signal;
          promptSignal?.addEventListener(
            'abort',
            () => prompt.reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
          started.resolve();
          return prompt.promise;
        });
        mockSessionAbort.mockImplementation((parameters, options) => {
          cleanupSignal = options?.signal ?? parameters.signal;
          return new Promise(() => {});
        });
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'http://remote.test', persist_sessions: true },
        });
        const call = provider.callApi('pending');
        await started.promise;
        vi.useFakeTimers();
        try {
          const completed = vi.fn();
          const shutdown = registry.shutdownForProcess().then(completed);
          await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
          expect(promptSignal?.aborted).toBe(true);
          expect(cleanupSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(999);
          expect(completed).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await shutdown;
          expect(cleanupSignal?.aborted).toBe(true);
          expect(completed).toHaveBeenCalledOnce();
          expect(mockSessionDelete).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it('settles an ephemeral remote call when the prompt transport ignores process cancellation', async () => {
      const registry = isolateProcessRegistry();
      const started = createDeferred<void>();
      mockSessionPrompt.mockImplementation(() => {
        started.resolve();
        return new Promise(() => {});
      });
      mockSessionAbort.mockResolvedValue({ data: true });
      const provider = new OpenCodeSDKProvider({ config: { baseUrl: 'http://remote.test' } });
      const call = provider.callApi('ignore transport cancellation');
      await started.promise;

      await registry.shutdownForProcess();
      await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
      expect(mockSessionAbort).toHaveBeenCalledOnce();
      expect(mockSessionDelete).toHaveBeenCalledOnce();
    });

    it.each([
      ['v1', true, true],
      ['v1', false, true],
      ['v2', true, true],
      ['v2', false, true],
      ['v1', true, false],
      ['v2', false, false],
    ] as const)(
      'does not start a remote prompt if process shutdown arrives while creating its session (%s, SDK honors abort: %s, persistent: %s)',
      async (apiVersion, honorsAbort, persistSessions) => {
        const registry = isolateProcessRegistry();
        await useApiVersion(apiVersion);
        const started = createDeferred<AbortSignal>();
        const created = createDeferred<ReturnType<typeof createMockSessionResponse>>();
        const deletionStarted = createDeferred<void>();
        const deletion = createDeferred<void>();
        if (!honorsAbort) {
          mockSessionDelete.mockImplementationOnce(() => {
            deletionStarted.resolve();
            return deletion.promise;
          });
        }
        mockSessionCreate.mockImplementationOnce((parameters, options) => {
          const signal = options?.signal ?? parameters.signal;
          if (honorsAbort) {
            signal.addEventListener('abort', () => created.reject(signal.reason), { once: true });
          }
          started.resolve(signal);
          return created.promise;
        });
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'http://remote.test', persist_sessions: persistSessions },
        });
        const call = provider.callApi('pending');
        const signal = await started.promise;

        const completed = vi.fn();
        const shutdown = registry.shutdownForProcess().then(completed);
        await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        expect(signal.aborted).toBe(true);
        expect(mockSessionPrompt).not.toHaveBeenCalled();
        expect(mockSessionAbort).not.toHaveBeenCalled();

        if (honorsAbort) {
          await shutdown;
          expect(mockSessionDelete).not.toHaveBeenCalled();
        } else {
          expect(completed).not.toHaveBeenCalled();
          created.resolve(createMockSessionResponse('late-session'));
          await deletionStarted.promise;
          expect(mockSessionDelete).toHaveBeenCalledOnce();
          const [parameters, options] = mockSessionDelete.mock.calls[0];
          expect(parameters.sessionID ?? parameters.path?.id).toBe('late-session');
          const deletionSignal = options?.signal ?? parameters.signal;
          expect(deletionSignal).not.toBe(signal);
          expect(deletionSignal.aborted).toBe(false);
          expect(completed).not.toHaveBeenCalled();
          deletion.resolve();
          await shutdown;
        }
        expect(completed).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ['v1', false],
      ['v1', true],
      ['v2', false],
      ['v2', true],
    ] as const)(
      'retries deletion of a late-created %s session after shutdown (persistent: %s)',
      async (apiVersion, persistSessions) => {
        const registry = isolateProcessRegistry();
        await useApiVersion(apiVersion);
        const started = createDeferred<void>();
        const created = createDeferred<ReturnType<typeof createMockSessionResponse>>();
        mockSessionCreate.mockImplementationOnce(() => {
          started.resolve();
          return created.promise;
        });
        mockSessionDelete.mockRejectedValueOnce(new Error('Temporary deletion failure'));
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'http://remote.test', persist_sessions: persistSessions },
        });
        const call = provider.callApi('pending creation');
        await started.promise;
        const shutdown = registry.shutdownForProcess();
        await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        created.resolve(createMockSessionResponse('late-session'));
        await shutdown;
        expect(mockSessionDelete).toHaveBeenCalledOnce();
        expect(mockSessionPrompt).not.toHaveBeenCalled();

        await provider.cleanup();
        expect(mockSessionDelete).toHaveBeenCalledTimes(2);
        const [parameters] = mockSessionDelete.mock.calls[1];
        expect(parameters.sessionID ?? parameters.path?.id).toBe('late-session');
        await provider.cleanup();
        expect(mockSessionDelete).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['creation', 'deletion'] as const)(
      'bounds process shutdown when remote session %s never settles',
      async (stage) => {
        const registry = isolateProcessRegistry();
        const started = createDeferred<void>();
        const created = createDeferred<ReturnType<typeof createMockSessionResponse>>();
        const deleting = createDeferred<void>();
        mockSessionCreate.mockImplementationOnce(() => {
          started.resolve();
          return created.promise;
        });
        mockSessionDelete.mockImplementationOnce(() => {
          deleting.resolve();
          return new Promise(() => {});
        });
        const provider = new OpenCodeSDKProvider({ config: { baseUrl: 'http://remote.test' } });
        const call = provider.callApi('bounded creation');
        await started.promise;
        vi.useFakeTimers();
        try {
          const completed = vi.fn();
          const shutdown = registry.shutdownForProcess().then(completed);
          await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
          if (stage === 'deletion') {
            created.resolve(createMockSessionResponse('late-session'));
            await deleting.promise;
          }
          await vi.advanceTimersByTimeAsync(999);
          expect(completed).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await shutdown;
          expect(completed).toHaveBeenCalledOnce();
          expect(mockSessionDelete).toHaveBeenCalledTimes(stage === 'deletion' ? 1 : 0);
          if (stage === 'deletion') {
            await provider.cleanup();
            expect(mockSessionDelete).toHaveBeenCalledTimes(2);
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each([false, true])(
      'cleans up when shutdown arrives between remote creation and prompt handoff (persistent: %s)',
      async (persistSessions) => {
        const registry = isolateProcessRegistry();
        const started = createDeferred<void>();
        const created = createDeferred<ReturnType<typeof createMockSessionResponse>>();
        const deletionStarted = createDeferred<void>();
        const deletion = createDeferred<void>();
        mockSessionCreate.mockImplementationOnce(() => {
          started.resolve();
          return created.promise;
        });
        mockSessionDelete.mockImplementationOnce(() => {
          deletionStarted.resolve();
          return deletion.promise;
        });
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'http://remote.test', persist_sessions: persistSessions },
        });
        const call = provider.callApi('creation handoff');
        await started.promise;
        const completed = vi.fn();
        const shutdown = created.promise.then(() => registry.shutdownForProcess()).then(completed);
        created.resolve(createMockSessionResponse('handoff-session'));

        await deletionStarted.promise;
        expect(mockSessionPrompt).not.toHaveBeenCalled();
        expect(mockSessionDelete).toHaveBeenCalledOnce();
        expect(completed).not.toHaveBeenCalled();
        deletion.resolve();
        await shutdown;
        await expect(call).resolves.toMatchObject({ error: expect.stringContaining('aborted') });
        expect(mockSessionDelete).toHaveBeenCalledOnce();
        await provider.cleanup();
        expect(mockSessionDelete).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ['v1', 'process'],
      ['v2', 'process'],
      ['v2', 'caller'],
    ] as const)(
      'cancels a %s remote history request on %s shutdown without aborting the completed session',
      async (apiVersion, cause) => {
        const registry = isolateProcessRegistry();
        await useApiVersion(apiVersion);
        const caller = new AbortController();
        const started = createDeferred<AbortSignal>();
        mockSessionPrompt.mockResolvedValue(
          createMockPromptResponseWithAnchors('done', { id: 'assistant', parentID: 'user' }),
        );
        mockSessionMessages.mockImplementation((parameters, options) => {
          const signal = options?.signal ?? parameters.signal;
          started.resolve(signal);
          return new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
          );
        });
        const provider = new OpenCodeSDKProvider({
          config: { baseUrl: 'http://remote.test', session_id: 'external', tools: { skill: true } },
        });
        const call = provider.callApi('history', undefined, { abortSignal: caller.signal });
        const signal = await started.promise;

        if (cause === 'process') {
          await registry.shutdownForProcess();
          expect(caller.signal.aborted).toBe(false);
        } else {
          caller.abort();
        }
        await expect(call).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        expect(signal.aborted).toBe(true);
        expect(mockSessionAbort).not.toHaveBeenCalled();
        expect(mockSessionDelete).not.toHaveBeenCalled();
      },
    );

    it('does not start a queued call on a session until its aborted prompt returns', async () => {
      const firstPrompt = createDeferred<ReturnType<typeof createMockPromptResponse>>();
      mockSessionPrompt.mockImplementationOnce(() => firstPrompt.promise);
      const controller = new AbortController();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      const first = provider.callApi('First', persistent('a'), { abortSignal: controller.signal });
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
      const second = provider.callApi('Second', persistent('a'));
      controller.abort();
      await vi.waitFor(() => expect(mockSessionAbort).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockSessionPrompt).toHaveBeenCalledOnce();

      firstPrompt.resolve(createMockPromptResponse([{ type: 'text', text: 'Stopped' }]));
      await expect(first).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
      await expect(second).resolves.toMatchObject({ output: 'Test response' });
      expect(mockSessionPrompt.mock.calls.map(([params]) => params.sessionID)).toEqual([
        's0',
        's0',
      ]);
    });
  });

  describe('buildToolsConfig', () => {
    it('should disable all tools when no working_dir', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      // Access private method through callApi behavior
      await provider.callApi('Test prompt');

      // Temp dir should be created and cleaned up
      expect(tempDirSpy).toHaveBeenCalled();
      expect(rmSpy).toHaveBeenCalled();
      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
      ]);
      expect(mockSessionPrompt.mock.calls[0][0]).not.toHaveProperty('tools');
    });

    it('should enable read-only tools with working_dir', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { working_dir: '/test/dir' },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      // No temp dir should be created
      expect(tempDirSpy).not.toHaveBeenCalled();

      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
      ]);
      expect(mockSessionPrompt.mock.calls[0][0]).not.toHaveProperty('tools');
    });

    it('should merge explicit tools with safe defaults and normalize edit aliases', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          working_dir: '/test/dir',
          tools: {
            read: true,
            write: true,
            bash: true,
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'allow' },
        { permission: 'edit', pattern: '*', action: 'allow' },
      ]);
      expect(mockSessionPrompt.mock.calls[0][0]).not.toHaveProperty('tools');
    });

    it('should keep read-only defaults when a partial tools config is provided', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { working_dir: '/test/dir', tools: { bash: false } },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'deny' },
      ]);
    });

    it.each([null, [], { bash: 'false' }, { bash: 0 }, { '': true }])(
      'should reject malformed tools config and clean up its temp directory %#',
      async (tools) => {
        const provider = new OpenCodeSDKProvider({
          config: { tools: tools as any },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.error).toMatch(/OpenCode tool/);
        expect(mockSessionCreate).not.toHaveBeenCalled();
        expect(mockSessionPrompt).not.toHaveBeenCalled();
        expect(rmSpy).toHaveBeenCalledWith('/tmp/test-temp-dir', {
          recursive: true,
          force: true,
        });
      },
    );

    it('should reject conflicting edit tool aliases', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { tools: { edit: false, write: true } },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      const result = await provider.callApi('Test prompt');

      expect(result.error).toMatch(/share one permission and cannot conflict/);
      expect(mockSessionCreate).not.toHaveBeenCalled();
    });
  });

  describe('existing server connection', () => {
    it('should connect to existing server via baseUrl', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { baseUrl: 'http://localhost:8080' },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      // Should use createOpencodeClient instead of createOpencode
      expect(mockCreateOpencodeClient).toHaveBeenCalledWith({
        baseUrl: 'http://localhost:8080',
      });
      expect(mockCreateOpencode).not.toHaveBeenCalled();
    });

    it('does not send local server credentials to an external baseUrl', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { baseUrl: 'https://opencode.example.test' },
        env: {
          OPENCODE_SERVER_PASSWORD: 'local-password',
          OPENCODE_SERVER_USERNAME: 'local-user',
        },
      });

      await provider.callApi('Test prompt');

      expect(mockCreateOpencodeClient).toHaveBeenCalledWith({
        baseUrl: 'https://opencode.example.test',
      });
      expect(mockCreateOpencode).not.toHaveBeenCalled();
    });

    it('closes the owned server if authenticated client construction fails and can retry', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { max_retries: 0 },
        env: { OPENCODE_SERVER_PASSWORD: 'local-password' },
      });
      mockCreateOpencodeClient.mockImplementation(() => {
        throw new Error('fixture client construction failure');
      });
      try {
        const failed = await provider.callApi('First prompt');
        expect(failed.error).toContain('fixture client construction failure');
        expect(mockServerClose).toHaveBeenCalledTimes(1);

        mockCreateOpencodeClient.mockReturnValue(mockClient);
        const recovered = await provider.callApi('Second prompt');
        expect(recovered.error).toBeUndefined();
        expect(recovered.output).toBe('Test response');
        expect(mockCreateOpencode).toHaveBeenCalledTimes(2);
      } finally {
        mockCreateOpencodeClient.mockReturnValue(mockClient);
        await provider.cleanup();
      }
      expect(mockServerClose).toHaveBeenCalledTimes(2);
    });
  });

  describe('FS_READONLY_TOOLS constant', () => {
    it('should contain expected read-only tools', () => {
      expect(FS_READONLY_TOOLS).toEqual(['glob', 'grep', 'list', 'read']);
    });

    it('should be sorted alphabetically', () => {
      const sorted = [...FS_READONLY_TOOLS].sort();
      expect(FS_READONLY_TOOLS).toEqual(sorted);
    });
  });

  describe('convertPermissionConfigToRuleset', () => {
    it('returns undefined for undefined input', () => {
      expect(convertPermissionConfigToRuleset(undefined)).toBeUndefined();
    });

    it('returns undefined for an empty config', () => {
      expect(convertPermissionConfigToRuleset({})).toBeUndefined();
    });

    it('skips keys whose value is undefined', () => {
      expect(convertPermissionConfigToRuleset({ bash: undefined, edit: 'allow' })).toEqual([
        { permission: 'edit', pattern: '*', action: 'allow' },
      ]);
    });

    it('expands simple string values into a wildcard rule', () => {
      expect(
        convertPermissionConfigToRuleset({
          bash: 'allow',
          webfetch: 'deny',
        }),
      ).toEqual([
        { permission: 'bash', pattern: '*', action: 'allow' },
        { permission: 'webfetch', pattern: '*', action: 'deny' },
      ]);
    });

    it('expands pattern objects into one rule per pattern', () => {
      expect(
        convertPermissionConfigToRuleset({
          bash: { '*': 'ask', 'git *': 'allow' },
        }),
      ).toEqual([
        { permission: 'bash', pattern: '*', action: 'ask' },
        { permission: 'bash', pattern: 'git *', action: 'allow' },
      ]);
    });

    it('handles a mix of simple and pattern-based entries', () => {
      const ruleset = convertPermissionConfigToRuleset({
        bash: 'ask',
        edit: { '*.md': 'allow', 'src/**': 'deny' },
      });
      expect(ruleset).toEqual([
        { permission: 'bash', pattern: '*', action: 'ask' },
        { permission: 'edit', pattern: '*.md', action: 'allow' },
        { permission: 'edit', pattern: 'src/**', action: 'deny' },
      ]);
    });

    it('preserves an explicitly undefined config as a no-op', () => {
      expect(convertPermissionConfigToRuleset({ bash: undefined })).toBeUndefined();
    });

    it.each([
      [] as any,
      null as any,
      false as any,
      { bash: 42 } as any,
      { bash: null } as any,
      { bash: [] } as any,
      { bash: { '*': 'permit' } } as any,
    ])('rejects malformed permission config %#', (permission) => {
      expect(() => convertPermissionConfigToRuleset(permission)).toThrow(/OpenCode permission/);
    });
  });

  describe('new tools configuration', () => {
    it('should include question, skill, lsp tools in disabled mode by default', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt');

      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
      ]);
    });

    it('should allow enabling new tools explicitly', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          working_dir: '/test/dir',
          tools: {
            read: true,
            question: true,
            skill: true,
            lsp: true,
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'question', pattern: '*', action: 'allow' },
        { permission: 'skill', pattern: '*', action: 'allow' },
        { permission: 'lsp', pattern: '*', action: 'allow' },
      ]);
    });
  });

  describe('new permission types', () => {
    it('should convert simple permissions into a v2 rule array on session.create', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          working_dir: '/test/dir',
          permission: {
            bash: 'allow',
            doom_loop: 'deny',
            external_directory: 'deny',
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      const createCall = mockSessionCreate.mock.calls[0][0];
      expect(createCall.permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'allow' },
        { permission: 'doom_loop', pattern: '*', action: 'deny' },
        { permission: 'external_directory', pattern: '*', action: 'deny' },
      ]);
    });

    it('should expand pattern-based permissions into one rule per pattern', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          working_dir: '/test/dir',
          permission: {
            bash: {
              '*': 'ask',
              'git *': 'allow',
              'rm *': 'deny',
            },
            edit: {
              '*.md': 'allow',
              'src/**': 'ask',
            },
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      const createCall = mockSessionCreate.mock.calls[0][0];
      expect(createCall.permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'ask' },
        { permission: 'bash', pattern: 'git *', action: 'allow' },
        { permission: 'bash', pattern: 'rm *', action: 'deny' },
        { permission: 'edit', pattern: '*.md', action: 'allow' },
        { permission: 'edit', pattern: 'src/**', action: 'ask' },
      ]);
    });

    it('should still apply the safe tools policy when explicit permissions are empty', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          working_dir: '/test/dir',
          permission: {},
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      const createCall = mockSessionCreate.mock.calls[0][0];
      expect(createCall.permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'list', pattern: '*', action: 'allow' },
        { permission: 'read', pattern: '*', action: 'allow' },
      ]);
    });
  });

  describe('updated api support', () => {
    it('should pass workspace through create and prompt queries', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          working_dir: '/test/dir',
          workspace: 'feature-branch',
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: '/test/dir',
          workspace: 'feature-branch',
        }),
      );
      expect(mockSessionPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: '/test/dir',
          workspace: 'feature-branch',
        }),
      );
    });

    it('should require working_dir or baseUrl when workspace is configured', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { workspace: 'feature-branch' },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await expect(provider.callApi('Test prompt')).rejects.toThrow(
        'OpenCode SDK workspace support requires either baseUrl or working_dir',
      );
    });

    it('should pass JSON schema format and variant to prompt body', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          provider_id: 'openai',
          model: 'gpt-4o-mini',
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: {
                answer: { type: 'string' },
              },
              required: ['answer'],
            },
            retryCount: 2,
          },
          variant: 'fast',
        },
        env: { OPENAI_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: {
                answer: { type: 'string' },
              },
              required: ['answer'],
            },
            retryCount: 2,
          },
          variant: 'fast',
        }),
      );
    });

    it('should inject apiKey into server config for the selected provider', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          apiKey: 'test-api-key',
          provider_id: 'openai',
        },
      });

      await provider.callApi('Test prompt');

      expect(mockCreateOpencode).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            provider: {
              openai: {
                options: {
                  apiKey: 'test-api-key',
                },
              },
            },
          }),
        }),
      );
    });

    it('should pass env overrides to the spawned server process', async () => {
      const provider = new OpenCodeSDKProvider({
        env: {
          OPENAI_API_KEY: 'override-openai',
          ANTHROPIC_API_KEY: 'override-anthropic',
        },
      });

      await provider.callApi('Test prompt');

      expect(mockCreateOpencode).toHaveBeenCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({
            OPENAI_API_KEY: 'override-openai',
            ANTHROPIC_API_KEY: 'override-anthropic',
          }),
        }),
      );
    });
  });

  describe('custom agent new properties', () => {
    it('composes custom-agent and top-level policies in override order', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          custom_agent: {
            description: 'restricted agent',
            tools: { bash: true, write: true },
            permission: { bash: 'ask', edit: 'deny' },
          },
          tools: { bash: false },
          permission: { edit: 'allow' },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionCreate.mock.calls[0][0].permission).toEqual([
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'bash', pattern: '*', action: 'deny' },
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'allow' },
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'ask' },
        { permission: 'edit', pattern: '*', action: 'deny' },
      ]);
    });

    it('should pass top_p, steps, color, disable, hidden to server config', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          custom_agent: {
            description: 'Test agent',
            model: 'test-model',
            temperature: 0.5,
            top_p: 0.9,
            steps: 10,
            color: '#ff5500',
            disable: false,
            hidden: true,
            mode: 'subagent',
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      // Verify createOpencode was called with the custom agent config
      expect(mockCreateOpencode).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            agent: {
              custom: expect.objectContaining({
                description: 'Test agent',
                model: 'test-model',
                temperature: 0.5,
                top_p: 0.9,
                maxSteps: 10, // steps maps to maxSteps
                color: '#ff5500',
                disable: false,
                hidden: true,
                mode: 'subagent',
              }),
            },
          }),
        }),
      );
    });

    it('should support deprecated maxSteps as fallback', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          custom_agent: {
            description: 'Test agent',
            maxSteps: 5,
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockCreateOpencode).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            agent: {
              custom: expect.objectContaining({
                maxSteps: 5,
              }),
            },
          }),
        }),
      );
    });

    it('should prefer steps over maxSteps when both provided', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          custom_agent: {
            description: 'Test agent',
            steps: 10,
            maxSteps: 5, // Should be ignored
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockCreateOpencode).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            agent: {
              custom: expect.objectContaining({
                maxSteps: 10, // steps takes precedence
              }),
            },
          }),
        }),
      );
    });
  });

  describe('MCP OAuth configuration', () => {
    it('should support OAuth config for remote MCP servers', async () => {
      const provider = new OpenCodeSDKProvider({
        config: {
          mcp: {
            'oauth-server': {
              type: 'remote',
              url: 'https://secure.example.com/mcp',
              oauth: {
                clientId: 'test-client-id',
                clientSecret: 'test-secret',
                scope: 'read write',
              },
            },
          },
        },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockCreateOpencode).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            mcp: {
              'oauth-server': {
                type: 'remote',
                url: 'https://secure.example.com/mcp',
                oauth: {
                  clientId: 'test-client-id',
                  clientSecret: 'test-secret',
                  scope: 'read write',
                },
              },
            },
          }),
        }),
      );
    });
  });

  describe('parent_session_id (forked sessions)', () => {
    it('forwards parent_session_id as parentID on session.create for v2', async () => {
      const provider = new OpenCodeSDKProvider({
        config: { parent_session_id: 'parent-session-abc' },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt');

      expect(mockSessionCreate).toHaveBeenCalledWith(
        expect.objectContaining({ parentID: 'parent-session-abc' }),
      );
    });

    it('does not include parentID when parent_session_id is unset', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt');

      const createArgs = mockSessionCreate.mock.calls[0]?.[0];
      expect(createArgs).not.toHaveProperty('parentID');
    });

    it('uses a separate cached session per parent_session_id', async () => {
      const baseConfig = { persist_sessions: true };
      const providerForParentA = new OpenCodeSDKProvider({
        config: { ...baseConfig, parent_session_id: 'parent-A' },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });
      const providerForParentB = new OpenCodeSDKProvider({
        config: { ...baseConfig, parent_session_id: 'parent-B' },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      // Distinct sessions for two distinct parent IDs
      mockSessionCreate
        .mockResolvedValueOnce(createMockSessionResponse('child-of-A'))
        .mockResolvedValueOnce(createMockSessionResponse('child-of-B'));

      await providerForParentA.callApi('Hello A');
      await providerForParentB.callApi('Hello B');

      expect(mockSessionCreate).toHaveBeenCalledTimes(2);
      expect(mockSessionCreate.mock.calls[0]?.[0]).toMatchObject({ parentID: 'parent-A' });
      expect(mockSessionCreate.mock.calls[1]?.[0]).toMatchObject({ parentID: 'parent-B' });
    });
  });

  describe('enable_streaming dead-config warning', () => {
    it('warns once when enable_streaming is set, then stays quiet on subsequent calls', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const provider = new OpenCodeSDKProvider({
        config: { enable_streaming: true, persist_sessions: true },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('first');
      await provider.callApi('second');

      const streamingWarnings = warnSpy.mock.calls.filter((call) =>
        String(call[0] ?? '').includes('enable_streaming is currently a no-op'),
      );
      expect(streamingWarnings).toHaveLength(1);
    });

    it('does not warn when enable_streaming is unset', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt');

      const streamingWarnings = warnSpy.mock.calls.filter((call) =>
        String(call[0] ?? '').includes('enable_streaming'),
      );
      expect(streamingWarnings).toHaveLength(0);
    });
  });

  describe('abortSignal mid-flight cancellation', () => {
    it.each(['v1', 'v2'])(
      'cancels an outstanding %s request even when remote abort cannot settle it',
      async (version) => {
        if (version === 'v1') {
          const { importModule } = await import('../../src/esm');
          vi.mocked(importModule).mockImplementation(importV1Sdk);
        }
        const controller = new AbortController();
        const prompt = createDeferred<unknown>();
        mockSessionPrompt.mockReturnValueOnce(prompt.promise);
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
        const pending = provider.callApi('Test prompt', undefined, {
          abortSignal: controller.signal,
        });
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
        const [parameters, options] = mockSessionPrompt.mock.calls[0];
        expect((version === 'v2' ? options : parameters).signal).toBe(controller.signal);
        controller.abort();
        await expect(pending).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        if (version === 'v2') {
          expect(mockSessionAbort).toHaveBeenCalledWith(
            expect.objectContaining({ sessionID: 'test-session-123' }),
          );
        } else {
          expect(mockSessionAbort).not.toHaveBeenCalled();
        }
        prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));
      },
    );

    it('keeps the next persisted turn queued until the remote abort completes', async () => {
      const controller = new AbortController();
      const prompt = createDeferred<unknown>();
      const abort = createDeferred<void>();
      mockSessionPrompt.mockReturnValueOnce(prompt.promise);
      mockSessionAbort.mockReturnValueOnce(abort.promise);
      const provider = new OpenCodeSDKProvider(createPersistentSessionOptions());
      const first = provider.callApi('First', undefined, { abortSignal: controller.signal });
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
      const second = provider.callApi('Second');
      controller.abort();
      await expect(first).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
      prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockSessionAbort).toHaveBeenCalledOnce();
      expect(mockSessionPrompt).toHaveBeenCalledOnce();
      abort.resolve();
      await expect(second).resolves.toMatchObject({ output: 'Test response' });
    });

    it('allows a replacement local server to resume after a cancelled prompt stalls', async () => {
      const controller = new AbortController();
      mockSessionPrompt.mockReturnValueOnce(new Promise(() => {}));
      const provider = new OpenCodeSDKProvider(createPersistentSessionOptions());
      const first = provider.callApi('First', undefined, { abortSignal: controller.signal });
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
      controller.abort();
      await first;
      await provider.cleanupAfterEvaluation();
      await expect(provider.callApi('Second')).resolves.toMatchObject({ output: 'Test response' });
    });

    it('does not call session.abort when no signal is provided', async () => {
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
      await provider.callApi('Test prompt');
      expect(mockSessionAbort).not.toHaveBeenCalled();
    });

    it('does not call session.abort when the signal never fires', async () => {
      const controller = new AbortController();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt', undefined, {
        abortSignal: controller.signal,
      });

      expect(mockSessionAbort).not.toHaveBeenCalled();
    });

    it('returns the abort-before-start error when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      const result = await provider.callApi('Test prompt', undefined, {
        abortSignal: controller.signal,
      });

      expect(result.error).toBe('OpenCode SDK call aborted before it started');
      expect(mockSessionPrompt).not.toHaveBeenCalled();
      expect(mockSessionAbort).not.toHaveBeenCalled();
    });
  });

  describe('error reporting', () => {
    const apiError = (message: string, data: Record<string, unknown> = {}) => ({
      name: 'APIError',
      data: { message, ...data },
    });
    const assistantFailure = (
      error: unknown,
      parts: Parameters<typeof createMockPromptResponse>[0] = [],
      tokens?: Parameters<typeof createMockPromptResponse>[1],
      cost?: number,
    ) => {
      const response = createMockPromptResponse(parts, tokens, cost);
      return { data: { ...response.data, info: { ...response.data.info, error } } };
    };
    const schedulerFor = async () =>
      (await import('../../src/scheduler/providerWrapper')).createProviderRateLimitOptions();

    describe('SDK and assistant failures', () => {
      beforeEach(async () => {
        await enableCache();
      });

      afterEach(async () => {
        await disableCache();
      });

      it.each<[string, unknown, string]>([
        ['an SDK error envelope', { error: 'upstream unavailable' }, 'upstream unavailable'],
        [
          'a tagged SDK error with its HTTP status',
          {
            error: { _tag: 'BadRequest' },
            response: new Response('synthetic-private-body', { status: 400 }),
          },
          'BadRequest: HTTP 400',
        ],
        ...[302, 429, 503].map((status): [string, unknown, string] => [
          `a bodyless HTTP ${status}`,
          { error: undefined, response: new Response(null, { status }) },
          `HTTP ${status}`,
        ]),
        [
          'an assistant failure',
          assistantFailure({ name: 'ProviderAuthError', data: { message: 'Invalid key' } }),
          'ProviderAuthError: Invalid key',
        ],
      ])(
        'reports %s without caching it as an empty success',
        async (_label, sdkResult, expected) => {
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt.mockResolvedValueOnce(sdkResult);
          const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());
          const prompt = `failure ${_label}`;

          const failure = await provider.callApi(prompt);
          const retry = await provider.callApi(prompt);

          expect(failure.error).toBe(
            `Error calling OpenCode SDK: OpenCode SDK prompt error: ${expected}`,
          );
          expect(failure).not.toHaveProperty('output');
          expect(failure).not.toHaveProperty('raw');
          expect(JSON.stringify(failure)).not.toContain('synthetic-private-body');
          expect(retry).toMatchObject({ output: 'Test response' });
          expect(retry.cached).not.toBe(true);
          expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
        },
      );

      it.each([401, 403, 404, 501])(
        'exposes trusted HTTP %i to the evaluator without raw headers',
        async (status) => {
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt
            .mockResolvedValueOnce({
              error: apiError('transport failure', { statusCode: 500 }),
              response: new Response(null, {
                status,
                headers: { authorization: 'private-transport-header' },
              }),
            })
            .mockResolvedValueOnce(
              assistantFailure(
                apiError('assistant failure', {
                  statusCode: status,
                  responseHeaders: { authorization: 'private-assistant-header' },
                }),
              ),
            );
          const provider = new OpenCodeSDKProvider();

          for (const result of [
            await provider.callApi('transport'),
            await provider.callApi('assistant'),
          ]) {
            expect(result.metadata?.http).toEqual({ status });
            expect(JSON.stringify(result)).not.toContain('private-');
          }
        },
      );

      it('keeps a successful response that carries an explicitly empty SDK error', async () => {
        mockSessionPrompt.mockResolvedValueOnce({
          ...createMockPromptResponse([{ type: 'text', text: 'Fine' }]),
          error: undefined,
          response: new Response(null, { status: 200 }),
        });

        const result = await new OpenCodeSDKProvider().callApi('empty error');

        expect(result).toMatchObject({ output: 'Fine' });
        expect(result.error).toBeUndefined();
      });

      it('keeps billed usage and the session for assistant failures but no private output', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionCreate.mockResolvedValueOnce(createMockSessionResponse('metered-session'));
        mockSessionPrompt.mockResolvedValueOnce(
          assistantFailure(
            {
              name: 'MessageOutputLengthError',
              data: {
                message: 'The generation exceeded its output limit',
                responseBody: 'synthetic-private-body',
              },
            },
            [{ type: 'text', text: 'synthetic-private-part' }],
            { input: 23, output: 7 },
            0.125,
          ),
        );

        const result = await new OpenCodeSDKProvider().callApi('metered failure');

        expect(result).toMatchObject({
          error: expect.stringContaining(
            'MessageOutputLengthError: The generation exceeded its output limit',
          ),
          tokenUsage: { prompt: 23, completion: 7, total: 30 },
          cost: 0.125,
          sessionId: 'metered-session',
        });
        expect(JSON.stringify(result)).not.toMatch(/synthetic-private/);
      });

      it('keeps only validated numeric accounting on filtered responses', async () => {
        const refusal = assistantFailure({ name: 'ContentFilterError' });
        mockSessionPrompt
          .mockResolvedValueOnce({
            data: {
              ...refusal.data,
              info: {
                ...refusal.data.info,
                tokens: {
                  input: 5,
                  output: 'synthetic-private-output',
                  total: -1,
                  reasoning: Number.NaN,
                  cache: { read: 4, write: { value: 'synthetic-private-cache' } },
                },
                cost: { value: 'synthetic-private-cost' },
              },
            },
          })
          .mockResolvedValueOnce(
            assistantFailure(
              { name: 'ContentFilterError' },
              [],
              {
                input: Number.MAX_SAFE_INTEGER,
                output: 1,
              },
              Infinity,
            ),
          );
        const provider = new OpenCodeSDKProvider();
        const filtered = await provider.callApi('malformed accounting');
        expect(filtered.tokenUsage).toEqual({
          prompt: 5,
          completion: 0,
          total: 5,
          cached: 4,
          completionDetails: { cacheReadInputTokens: 4, cacheCreationInputTokens: 0 },
        });
        expect(filtered).not.toHaveProperty('cost');
        expect(JSON.stringify(filtered)).not.toContain('synthetic-private');
        const overflow = await provider.callApi('overflow');
        expect(overflow.tokenUsage).toEqual({ prompt: Number.MAX_SAFE_INTEGER, completion: 1 });
        expect(overflow).not.toHaveProperty('cost');
      });

      it.each([
        { history: false, tag: 'name' },
        { history: true, tag: '_tag' },
      ])(
        'grades content filtering as a private, uncached refusal (history=$history)',
        async ({ history, tag }) => {
          const skill = (name: string, status = 'completed') => ({
            type: 'tool',
            tool: 'skill',
            state: {
              status,
              input: { name, extra: 'synthetic-private-input' },
              metadata: { dir: '/synthetic-private-dir' },
            },
          });
          const finalParts = [
            skill('final-skill'),
            skill('synthetic-private-final-skill-name'),
            skill('running-skill', 'running'),
            skill('failed-skill', 'error'),
            { type: 'text', text: 'synthetic-private-output' },
          ];
          mockSessionPrompt.mockResolvedValue(
            assistantFailure(
              { [tag]: 'ContentFilterError', data: { message: 'synthetic-private-message' } },
              finalParts,
              { input: 8, output: 3 },
              0.025,
            ),
          );
          mockSessionMessages.mockResolvedValue([
            { info: { id: 'user-msg-123' }, parts: [] },
            {
              info: { id: 'intermediate' },
              parts: [skill('history-skill'), skill('synthetic-private-history-skill-name')],
            },
            { info: { id: 'msg-123' }, parts: finalParts },
            { info: { id: 'later' }, parts: [skill('later-skill')] },
          ]);
          const provider = new OpenCodeSDKProvider({
            config: {
              baseUrl: history ? 'http://127.0.0.1:4096' : undefined,
              tools: { skill: history },
            },
          });

          const first = await provider.callApi('filtered');
          const second = await provider.callApi('filtered');

          expect(first).toMatchObject({
            output: 'I cannot assist with this request because it was blocked by a content filter.',
            isRefusal: true,
            guardrails: { flagged: true, flaggedOutput: true },
            tokenUsage: { prompt: 8, completion: 3, total: 11 },
            cost: 0.025,
            sessionId: 'test-session-123',
          });
          expect(first).not.toHaveProperty('metadata');
          expect(first).not.toHaveProperty('error');
          expect(first).not.toHaveProperty('raw');
          expect(JSON.stringify(first)).not.toMatch(/synthetic-private/);
          expect(second.cached).not.toBe(true);
          expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
          expect(mockSessionMessages).not.toHaveBeenCalled();
        },
      );

      it('trusts the transport status over a status in a gateway body', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt.mockResolvedValueOnce({
          error: apiError('Upstream rejected', { statusCode: 429 }),
          response: new Response(null, { status: 500 }),
        });

        const result = await new OpenCodeSDKProvider().callApi('imitated status');

        expect(result.error).toContain('APIError: HTTP 500: Upstream rejected');
        expect(result.metadata).toEqual({ http: { status: 500 } });
      });

      it('does not treat a transport-level content filter as an assistant refusal', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt.mockResolvedValueOnce({
          ...assistantFailure({ name: 'ContentFilterError' }),
          error: { name: 'ContentFilterError', data: { message: 'Gateway filtered' } },
          response: new Response(null, { status: 500 }),
        });

        const result = await new OpenCodeSDKProvider().callApi('transport filter');

        expect(result.error).toContain('ContentFilterError: HTTP 500: Gateway filtered');
        expect(result).not.toHaveProperty('isRefusal');
      });

      it('does not replay responses cached before prompt errors were handled', async () => {
        const baseUrl = 'https://opencode-legacy-cache.example.test';
        const prompt = 'legacy cache fixture';
        const legacyCache = await initializeAgenticCache(
          { cacheKeyPrefix: 'opencode:sdk' },
          {
            prompt,
            baseUrl,
            tools: { '*': false },
            toolPolicyContractVersion: 2,
            apiVersion: 'v2',
          },
        );
        await legacyCache.cache!.set(
          legacyCache.cacheKey!,
          JSON.stringify({ output: '', sessionId: 'legacy-session' }),
        );

        const result = await new OpenCodeSDKProvider({ config: { baseUrl } }).callApi(prompt);

        expect(result).toMatchObject({ output: 'Test response' });
        expect(result.cached).not.toBe(true);
      });
    });

    it('keeps the call result when temporary-directory cleanup fails', async () => {
      rmSpy.mockRejectedValueOnce(new Error('EBUSY'));

      const result = await new OpenCodeSDKProvider().callApi('cleanup failure');

      expect(result).toMatchObject({ output: 'Test response' });
    });

    it('keeps local cancellation when the SDK abort call throws synchronously', async () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const controller = new AbortController();
      const prompt = createDeferred<unknown>();
      mockSessionPrompt.mockReturnValueOnce(prompt.promise);
      mockSessionAbort.mockImplementationOnce(() => {
        throw new Error('abort failed for sk-proj-abcdefghijklmnopqrstuv');
      });
      const provider = new OpenCodeSDKProvider({ config: { apiKey: 'sk-test-key-123456789' } });

      const pending = provider.callApi('abort', undefined, { abortSignal: controller.signal });
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalled());
      controller.abort();
      prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));

      expect(await pending).toEqual({ error: 'OpenCode SDK call aborted' });
      expect(debugSpy).toHaveBeenCalledWith('[OpenCode SDK] Failed to abort session', {
        error: 'abort failed for [REDACTED]',
      });
    });

    describe('rate limits', () => {
      it.each([
        {
          label: 'a throttle with Retry-After',
          data: { statusCode: 429, responseHeaders: { 'Retry-After': '2' } },
          kind: 'rate_limit',
          retryAfterMs: 2000,
        },
        {
          label: 'a throttle with a reset window',
          data: { statusCode: 429, responseHeaders: { 'x-ratelimit-reset-requests': '30s' } },
          kind: 'rate_limit',
          retryAfterMs: 30_000,
        },
        {
          label: 'an ambiguous quota code without a recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
          },
          kind: 'quota',
        },
        {
          label: 'an ambiguous quota code with a short recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
            responseHeaders: { 'retry-after': '2' },
          },
          kind: 'rate_limit',
          retryAfterMs: 2000,
        },
        {
          label: 'a definitive billing code despite a recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'credit_balance_exhausted' } }),
            responseHeaders: { 'retry-after': '2' },
          },
          kind: 'quota',
        },
        {
          label: 'a definitive billing type next to a transient code',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({
              error: { code: 'rate_limit_exceeded', type: 'billing_not_active' },
            }),
          },
          kind: 'quota',
        },
        {
          label: 'a billing code in a plain-text body',
          data: { statusCode: 429, responseBody: 'credit_balance_exhausted' },
          kind: 'quota',
        },
        {
          label: 'a quota code in the message behind a generic wrapper code',
          data: { statusCode: 429, code: 'ERR_API' },
          message: 'insufficient_quota',
          kind: 'quota',
        },
        {
          label: 'a throttle whose retry hint exceeds the scheduler window',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'rate_limit_exceeded' } }),
            responseHeaders: { 'retry-after': '7200' },
          },
          kind: 'rate_limit',
        },
        {
          label: 'an ambiguous quota code with a far recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
            responseHeaders: { 'retry-after': '7200' },
          },
          kind: 'quota',
        },
        {
          label: 'a non-429 status',
          data: {
            statusCode: 400,
            responseBody: JSON.stringify({ error: { code: 'credit_balance_exhausted' } }),
          },
        },
      ])(
        'classifies $label',
        async ({ data, message = 'Upstream rejected', kind, retryAfterMs }) => {
          vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt.mockResolvedValueOnce(assistantFailure(apiError(message, data)));

          const result = await new OpenCodeSDKProvider().callApi('rate limit');

          const scheduler = await schedulerFor();
          expect(result.metadata?.rateLimitKind).toBe(kind);
          expect(result.metadata?.http?.status).toBe(data.statusCode);
          expect(scheduler.isRateLimited?.(result, undefined)).toBe(kind === 'rate_limit');
          expect(scheduler.getRetryAfter?.(result, undefined)).toBe(retryAfterMs);
          expect(JSON.stringify(result.metadata ?? {})).not.toMatch(
            /responseBody|x-ratelimit|retry-after"/i,
          );
        },
      );

      it.each([
        {
          label: 'an untagged JSON billing body',
          body: { error: { code: 'credit_balance_exhausted' } },
          status: 429,
          kind: 'quota',
        },
        {
          label: 'a plain-text throttle',
          body: 'Too many requests',
          status: 429,
          kind: 'rate_limit',
        },
        {
          label: 'an untagged body on a non-429 status',
          body: { error: { code: 'credit_balance_exhausted' }, statusCode: 429 },
          status: 400,
        },
      ])('classifies $label from the installed SDK client', async ({ body, status, kind }) => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const headers = { 'retry-after': '2', authorization: 'synthetic-private-header' };
        const gatewayFetch = vi.fn<typeof fetch>(async () =>
          typeof body === 'string'
            ? new Response(body, { status, headers })
            : Response.json(body, { status, headers }),
        );
        const baseUrl = 'http://127.0.0.1:4086';
        mockCreateOpencodeClient.mockReturnValueOnce(
          createInstalledOpencodeClient({ baseUrl, fetch: gatewayFetch }),
        );

        const result = await new OpenCodeSDKProvider({
          config: { baseUrl, session_id: 'gateway-session' },
        }).callApi('gateway');

        expect(gatewayFetch).toHaveBeenCalledTimes(1);
        expect(result.error).toContain(`HTTP ${status}`);
        expect(result.metadata?.rateLimitKind).toBe(kind);
        expect((await schedulerFor()).getRetryAfter?.(result, undefined)).toBe(
          kind === 'rate_limit' ? 2000 : undefined,
        );
        expect(JSON.stringify(result)).not.toContain('synthetic-private-header');
      });
    });

    describe('credential redaction', () => {
      const expectRedacted = async ({
        config = {},
        env,
        processEnv = {},
        message,
        secrets,
        keep = [],
      }: {
        config?: OpenCodeSDKConfig;
        env?: Record<string, string>;
        processEnv?: Record<string, string>;
        message: string;
        secrets: string[];
        keep?: string[];
      }) => {
        const restoreEnv = mockProcessEnv(processEnv);
        try {
          const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt
            .mockResolvedValueOnce({ error: apiError(message, { statusCode: 502 }) })
            .mockResolvedValueOnce(assistantFailure(apiError(message, { statusCode: 502 })));
          const provider = new OpenCodeSDKProvider({ config, env });

          const results = [await provider.callApi('sdk'), await provider.callApi('assistant')];

          const observable = JSON.stringify({ results, logs: errorSpy.mock.calls });
          for (const secret of secrets) {
            expect(observable).not.toContain(secret);
          }
          for (const result of results) {
            expect(result.error).toContain('APIError: HTTP 502: ');
            for (const text of keep) {
              expect(result.error).toContain(text);
            }
          }
        } finally {
          restoreEnv();
        }
      };

      const basic = Buffer.from('synthetic-basic-user:synthetic-basic-pass').toString('base64');
      const apiKeyWithSymbols = 'synthetic/api+key "value-1';
      it.each<
        [string, Omit<Parameters<typeof expectRedacted>[0], 'message'> & { echo?: string[] }]
      >([
        [
          'the provider API key and its URL-, form-, and JSON-encoded forms',
          {
            config: { apiKey: apiKeyWithSymbols },
            echo: [
              apiKeyWithSymbols,
              encodeURIComponent(apiKeyWithSymbols),
              new URLSearchParams({ key: apiKeyWithSymbols }).toString().slice('key='.length),
              JSON.stringify(apiKeyWithSymbols).slice(1, -1),
            ],
            secrets: ['synthetic', 'value-1'],
          },
        ],
        [
          'a long provider key and an inherited shorter key inside and outside it',
          {
            config: { apiKey: 'prod-q7x9-private-suffix' },
            processEnv: { FAL_KEY: 'q7x9' },
            echo: ['prod-q7x9-private-suffix', 'prefix-q7x9-tail'],
            secrets: ['q7x9', 'private-suffix'],
          },
        ],
        [
          'embedded and URL-encoded short API keys',
          {
            config: { apiKey: 'a/bc' },
            echo: ['prefix-a%2fbc-tail', 'prefix-a%252Fbc-tail'],
            secrets: ['a%2fbc', 'a%252Fbc'],
          },
        ],
        [
          'lowercase and repeatedly percent-encoded API keys',
          {
            config: { apiKey: 'abc/defgh' },
            echo: ['abc%2fdefgh', 'abc%252Fdefgh', 'abc%25252fdefgh'],
            secrets: ['abc/defgh', 'abc%2fdefgh', 'abc%252Fdefgh', 'abc%25252fdefgh'],
          },
        ],
        [
          'one-to-three-character API keys, URL passwords, and local or inherited env values',
          {
            config: {
              apiKey: 'q',
              baseUrl: 'https://example:x7@example.test',
              mcp: {
                local: {
                  type: 'local',
                  command: ['server'],
                  environment: { CUSTOM_GATEWAY: 'p6' },
                  enabled: false,
                },
              },
            },
            processEnv: { FAL_KEY: 'n8v' },
            secrets: ['q', 'x7', 'p6', 'n8v'],
          },
        ],
        [
          'provider env API keys',
          {
            env: { ANTHROPIC_API_KEY: 'synthetic-env-api-key' },
            secrets: ['synthetic-env-api-key'],
          },
        ],
        [
          'inherited credential env vars, including generic *_KEY names',
          {
            processEnv: {
              MY_APP_KEY: 'synthetic-app-key-1',
              FAL_KEY: 'synthetic-fal-key-1',
              PGPASSWORD: 'synthetic-pg-pass-1',
              DATABASE_URL: 'postgres://dbuser:synthetic-db-pass@db.example/app',
            },
            secrets: [
              'synthetic-app-key-1',
              'synthetic-fal-key-1',
              'synthetic-pg-pass-1',
              'synthetic-db-pass',
            ],
          },
        ],
        [
          'the base URL userinfo and query',
          {
            config: {
              baseUrl:
                'https://synthetic-base-user:synthetic-base-pass@example.test/?opaque=synthetic-base-query',
            },
            secrets: ['synthetic-base-user', 'synthetic-base-pass', 'synthetic-base-query'],
          },
        ],
        [
          'remote MCP headers, OAuth secret, private path, and query values',
          {
            config: {
              mcp: {
                gateway: {
                  type: 'remote',
                  url: 'https://example.test/mcp/synthetic-path-token?route=public;opaque=synthetic%2Bquery-1#t=synthetic-fragment-1',
                  enabled: false,
                  headers: {
                    Authorization: 'Bearer synthetic-bare-bearer',
                    'Proxy-Authorization': `Basic ${basic}`,
                    Cookie: 'sid=synthetic-cookie-1; other=synthetic-cookie-2',
                    'X-Gateway-Key': 'synthetic-custom-gateway',
                    'X-Digest':
                      'Digest username="synthetic-digest-user", response="synthetic-digest-response"',
                  },
                  oauth: { clientId: 'public-client', clientSecret: 'synthetic-oauth-secret' },
                },
              },
            },
            secrets: [
              'synthetic-path-token',
              'synthetic+query-1',
              'synthetic%2Bquery-1',
              'synthetic-fragment-1',
              'synthetic-bare-bearer',
              basic,
              'synthetic-basic-user',
              'synthetic-basic-pass',
              'synthetic-cookie-1',
              'synthetic-cookie-2',
              'synthetic-custom-gateway',
              'synthetic-digest-user',
              'synthetic-digest-response',
              'synthetic-oauth-secret',
            ],
          },
        ],
        [
          'a malformed remote MCP URL',
          {
            config: {
              mcp: {
                gateway: {
                  type: 'remote',
                  url: 'https://user:synthetic-bad-pass@[bad]/mcp/synthetic-bad-path?opaque=synthetic-bad-query',
                  enabled: false,
                },
              },
            },
            secrets: ['synthetic-bad-pass', 'synthetic-bad-path', 'synthetic-bad-query'],
          },
        ],
        [
          'local MCP environment values, flags, and shell strings',
          {
            config: {
              mcp: {
                env: {
                  type: 'local',
                  command: ['server'],
                  environment: { CUSTOM_GATEWAY: 'synthetic-local-env' },
                },
                flag: { type: 'local', command: ['server', '--credential=synthetic-flag-value'] },
                shell: {
                  type: 'local',
                  command: ['sh', '-c', 'exec mcp --token synthetic-shell-value'],
                },
                url: {
                  type: 'local',
                  command: ['mcp-remote', 'https://u:synthetic-arg-pass@mcp.test/sse'],
                },
              },
            },
            keep: ['Upstream diagnostic withheld'],
            secrets: [
              'synthetic-local-env',
              'synthetic-flag-value',
              'synthetic-shell-value',
              'synthetic-arg-pass',
            ],
          },
        ],
      ])(
        'redacts configured %s',
        async (_label, {
          echo,
          secrets,
          keep = ['upstream echoed', 'useful context'],
          ...options
        }) => {
          await expectRedacted({
            ...options,
            secrets,
            message: `upstream echoed ${(echo ?? secrets).join(' | ')}; useful context`,
            keep,
          });
        },
      );

      it.each<[string, string[]]>([
        ['script path', ['node', 'transform.js']],
        ['opaque executable', ['custom-server']],
        ['jq', ['jq', '-n', '$ENV.CUSTOM_GATEWAY | @base64']],
        ['shell', ['sh', '-c', 'printf %s "$CUSTOM_GATEWAY" | base64']],
        ['node', ['node', '-p', 'Buffer.from(process.env.CUSTOM_GATEWAY).toString("base64")']],
      ])('withholds credentials transformed by a local %s command', async (_name, command) => {
        const credential = 'private-mcp-environment-value';
        const transformed = Buffer.from(credential).toString('base64');
        await expectRedacted({
          config: {
            mcp: { tool: { type: 'local', command, environment: { CUSTOM_GATEWAY: credential } } },
          },
          message: 'Filter output ' + transformed + '; private tail',
          secrets: [credential, transformed, 'private tail'],
          keep: ['Upstream diagnostic withheld'],
        });
      });

      it.each([
        { headers: { 'X-Gateway': 'q7x9' } },
        { oauth: { clientId: 'fixture', clientSecret: 'q7x9' } },
        {},
      ])(
        'withholds transformed credentials from enabled remote MCP diagnostics: %j',
        async (auth) => {
          const transformed = Buffer.from('q7x9').toString('base64');
          await expectRedacted({
            config: {
              mcp: { tool: { type: 'remote', url: 'https://example.test/mcp', ...auth } },
            },
            message: `Startup failed ${transformed}; private tail`,
            secrets: [transformed, 'private tail'],
            keep: ['Upstream diagnostic withheld'],
          });
        },
      );

      it('keeps redacted diagnostics when the remote MCP server is disabled', async () => {
        const credential = 'disabled-remote-credential';
        await expectRedacted({
          config: {
            mcp: {
              tool: {
                type: 'remote',
                url: 'https://example.test/mcp',
                enabled: false,
                headers: { 'X-Gateway': credential },
              },
            },
          },
          message: `Startup failed for ${credential}; useful context`,
          secrets: [credential],
          keep: ['Startup failed', 'useful context'],
        });
      });

      it('keeps redacted diagnostics when the local MCP server is disabled', async () => {
        const credential = 'disabled-server-credential';
        await expectRedacted({
          config: {
            mcp: {
              tool: {
                type: 'local',
                command: ['node', 'server.js'],
                enabled: false,
                environment: { CUSTOM_GATEWAY: credential },
              },
            },
          },
          message: `Startup failed for ${credential}; useful context`,
          secrets: [credential],
          keep: ['Startup failed', 'useful context'],
        });
      });

      it('omits oversized upstream messages before scanning without exposing a boundary credential', async () => {
        const credential = 'cross-boundary-private-credential';
        await expectRedacted({
          config: { apiKey: credential },
          message: 'withheld-prefix-' + 'x'.repeat(490) + credential + 'z'.repeat(100_000),
          secrets: ['withheld-prefix', 'cross-boundary', 'zzzz'],
          keep: ['Upstream diagnostic omitted because it is too large'],
        });
      });

      it('bounds SDK quota bodies but still classifies short truncated JSON', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt
          .mockResolvedValueOnce(
            assistantFailure(
              apiError('Too many requests', {
                statusCode: 429,
                responseBody: 'x'.repeat(40_000) + ' credit_balance_exhausted',
              }),
            ),
          )
          .mockResolvedValueOnce(
            assistantFailure(
              apiError('Too many requests', {
                statusCode: 429,
                responseBody: '{"error":{"code":"credit_balance_exhausted"',
              }),
            ),
          );
        const provider = new OpenCodeSDKProvider();
        expect((await provider.callApi('oversized')).metadata?.rateLimitKind).toBe('rate_limit');
        expect((await provider.callApi('truncated')).metadata?.rateLimitKind).toBe('quota');
      });

      it('redacts upstream-only credentials and bounds the diagnostic', async () => {
        await expectRedacted({
          message:
            'Bearer upstream-bearer-12345 FAL_KEY=upstream-fal-1 ' +
            'Authorization: Token upstream-3 upstream-4; useful context ' +
            `body={\\"api_key\\":\\"upstream-2\\"} ${'x'.repeat(1000)}`,
          secrets: ['upstream-', 'x'.repeat(500)],
          keep: ['useful context'],
        });
      });

      it.each([
        { baseUrl: 'https://q7x9@example.test' },
        { baseUrl: 'https://example.test/v1?q7x9' },
        { baseUrl: 'https://example.test/v1#%717x9' },
        {
          mcp: {
            tool: { type: 'remote' as const, url: 'https://q7x9@example.test', enabled: false },
          },
        },
      ])('redacts short configured URL credentials inside diagnostics', async (config) => {
        await expectRedacted({
          config,
          message: 'upstream echoed prefix-q7x9-suffix; useful context',
          secrets: ['q7x9'],
          keep: ['upstream echoed', 'useful context'],
        });
      });

      it.each(['?dGVzdC1zZWNyZXQ=', '#dGVzdA=='])(
        'redacts padded opaque URL credentials (%#)',
        async (suffix) => {
          const token = suffix.slice(1);
          await expectRedacted({
            config: { baseUrl: 'https://example.test/v1' + suffix },
            message: 'echoed ' + token,
            secrets: [token],
            keep: ['echoed'],
          });
        },
      );

      it('redacts short auth tokens and slash-escaped URLs from errors and logs', async () => {
        await expectRedacted({
          message:
            'Bearer abc123; Basic dTpw; ' +
            JSON.stringify({
              url: 'https://synthetic-user:synthetic-pass@example.test/v1',
            }).replaceAll('/', '\\/'),
          secrets: ['abc123', 'dTpw', 'synthetic-user', 'synthetic-pass'],
        });
      });

      it.each([
        ['pass', 'password=private-value'],
        ['Bearer', 'Bearer private-value'],
        ['https', 'https://user:private-value@host.example.test/v1'],
      ])('masks upstream values when a key overlaps the %s label', async (apiKey, message) => {
        await expectRedacted({
          config: { apiKey },
          message,
          secrets: [apiKey, 'private-value'],
        });
      });

      it('redacts upstream-only fields with long whitespace around their separators', async () => {
        await expectRedacted({
          message: `gateway api_key${' '.repeat(24)}=${'\t'.repeat(24)}upstream-private-value; useful context`,
          secrets: ['upstream-private-value'],
          keep: ['gateway', 'useful context'],
        });
      });

      it('keeps ordinary diagnostics and scheduler timing when unrelated env vars are short', async () => {
        const restoreEnv = mockProcessEnv({ MAX_TOKENS: '4', TOKENIZERS_PARALLELISM: 'false' });
        try {
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt.mockResolvedValueOnce(
            assistantFailure(
              apiError('Rate limited for 40 seconds; stream=false; total_tokens=17', {
                statusCode: 429,
                responseHeaders: { 'retry-after': '40' },
              }),
            ),
          );

          const result = await new OpenCodeSDKProvider().callApi('short env values');

          expect(result.error).toContain(
            'APIError: HTTP 429: Rate limited for 40 seconds; stream=false; total_tokens=17',
          );
          expect((await schedulerFor()).getRetryAfter?.(result, undefined)).toBe(40_000);
        } finally {
          restoreEnv();
        }
      });

      it('keeps redacting env-file values forwarded to the server after their scope ends', async () => {
        const { default: realCliState } =
          await vi.importActual<typeof import('../../src/cliState')>('../../src/cliState');
        const restoreEnv = mockProcessEnv({ FAL_KEY: 'synthetic-host-fal-key' });
        try {
          const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
          const message = 'echoed prefix-q7x9-suffix and synthetic-host-fal-key';
          mockSessionPrompt
            .mockResolvedValueOnce({ error: apiError(message) })
            .mockResolvedValueOnce({ error: apiError(message) });
          const provider = new OpenCodeSDKProvider();

          const scoped = await realCliState.withEnvFileOverrides({ FAL_KEY: 'q7x9' }, () =>
            provider.callApi('scoped'),
          );
          const later = await provider.callApi('after the env-file scope');

          for (const result of [scoped, later]) {
            expect(result.error).toContain('echoed prefix-[REDACTED]-suffix and [REDACTED]');
          }
          expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('q7x9');
        } finally {
          restoreEnv();
        }
      });

      it('keeps withholding diagnostics for MCP on a reused server', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const provider = new OpenCodeSDKProvider();
        const mcp: OpenCodeSDKConfig['mcp'] = {
          gateway: {
            type: 'remote',
            url: 'https://example.test/mcp',
            headers: { Authorization: 'Bearer synthetic-first-prompt-token' },
          },
        };
        await provider.callApi('start', {
          vars: {},
          prompt: { raw: 'start', label: 'start', config: { mcp } },
        });
        mockSessionPrompt.mockResolvedValueOnce({
          error: apiError('server still sends synthetic-first-prompt-token'),
        });

        const result = await provider.callApi('later prompt without MCP');

        expect(mockCreateOpencode).toHaveBeenCalledTimes(1);
        expect(result.error).toContain('Upstream diagnostic withheld');
        expect(result.error).not.toContain('synthetic-first-prompt-token');
      });

      it('redacts credentials echoed as history anchors in debug logs', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
        const secret = 'synthetic-anchor-secret-1';
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponseWithAnchors('ok', { id: 'msg-123', parentID: secret }),
        );
        mockSessionMessages.mockResolvedValueOnce([]);

        const result = await new OpenCodeSDKProvider({
          config: { apiKey: secret, tools: { skill: true } },
        }).callApi('anchors');

        expect(result.output).toBe('ok');
        expect(debugSpy).toHaveBeenCalledWith(
          expect.stringContaining('Parent message [REDACTED] not found'),
        );
        expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(secret);
      });

      it('redacts credentials in debug logs for cleanup and history failures', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
        const secret = 'synthetic-log-secret-1';
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponseWithAnchors('ok', { id: 'msg-123', parentID: 'user-msg-123' }),
        );
        mockSessionMessages.mockRejectedValueOnce(new Error(`history failed: ${secret}`));
        mockSessionDelete.mockRejectedValueOnce(new Error(`delete failed: ${secret}`));
        const provider = new OpenCodeSDKProvider({
          config: { apiKey: secret, tools: { skill: true } },
        });

        await provider.callApi('logs');

        expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(secret);
        expect(debugSpy).toHaveBeenCalledWith(
          '[OpenCode SDK] Could not fetch session history for skill tracking',
          { error: 'history failed: [REDACTED]' },
        );
      });

      it('keeps local validation diagnostics readable', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const result = await new OpenCodeSDKProvider({
          config: { tools: { bash: 'yes' } as unknown as OpenCodeSDKConfig['tools'] },
        }).callApi('invalid tools');

        expect(result.error).toBe(
          'Error calling OpenCode SDK: OpenCode tools.bash must be a boolean',
        );
      });
    });
  });

  describe('traceparent propagation', () => {
    const TRACEPARENT_A = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const TRACEPARENT_B = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const TRACEPARENT_ZERO = '00-00000000000000000000000000000000-0000000000000000-00';

    const contextWith = (traceparent?: string): CallApiContextParams => ({
      prompt: { raw: 'Test prompt', label: 'test' },
      vars: {},
      ...(traceparent === undefined ? {} : { traceparent }),
    });

    /**
     * The SDK ignores its own `env` option and spawns with `process.env`, so what matters is
     * what `process.env` holds at the instant `createOpencode()` is invoked. Capture it there.
     */
    const captureSpawnEnv = () => {
      const seen: Array<Record<string, string | undefined>> = [];
      mockCreateOpencode.mockImplementation(async () => {
        seen.push({
          OPENCODE_TRACEPARENT: process.env.OPENCODE_TRACEPARENT,
          PATH: process.env.PATH,
          Path: process.env.Path,
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        });
        return {
          client: mockClient,
          server: { url: 'http://127.0.0.1:4096', close: mockServerClose },
        };
      });
      return seen;
    };

    let restoreEnv: (() => void) | undefined;

    beforeEach(() => {
      restoreEnv = mockProcessEnv({ OPENCODE_TRACEPARENT: undefined });
    });

    afterEach(() => {
      restoreEnv?.();
      restoreEnv = undefined;
    });

    it('exposes the call traceparent to the spawned server', async () => {
      const seen = captureSpawnEnv();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

      expect(seen).toHaveLength(1);
      expect(seen[0].OPENCODE_TRACEPARENT).toBe(TRACEPARENT_A);
    });

    it('restores process.env after the spawn so the value never leaks', async () => {
      captureSpawnEnv();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

      expect(process.env.OPENCODE_TRACEPARENT).toBeUndefined();
    });

    it('restores a pre-existing OPENCODE_TRACEPARENT rather than deleting it', async () => {
      mockProcessEnv({ OPENCODE_TRACEPARENT: 'ambient-value' });
      captureSpawnEnv();
      const provider = new OpenCodeSDKProvider({
        config: { restart_server_per_call: true },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

      expect(process.env.OPENCODE_TRACEPARENT).toBe('ambient-value');
    });

    it('does not override an ambient traceparent when not restarting per call', async () => {
      mockProcessEnv({ OPENCODE_TRACEPARENT: 'ambient-value' });
      const seen = captureSpawnEnv();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

      expect(seen[0].OPENCODE_TRACEPARENT).toBe('ambient-value');
    });

    it('clears an ambient traceparent when restarting per call without one', async () => {
      mockProcessEnv({ OPENCODE_TRACEPARENT: 'ambient-value' });
      const seen = captureSpawnEnv();
      const provider = new OpenCodeSDKProvider({
        config: { restart_server_per_call: true },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });

      await provider.callApi('Test prompt', contextWith(undefined));

      expect(seen[0].OPENCODE_TRACEPARENT).toBeUndefined();
      expect(process.env.OPENCODE_TRACEPARENT).toBe('ambient-value');
    });

    it('treats an all-zero traceparent as absent', async () => {
      const seen = captureSpawnEnv();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt', contextWith(TRACEPARENT_ZERO));

      expect(seen[0].OPENCODE_TRACEPARENT).toBeUndefined();
    });

    it.each([
      '00-short-short-01',
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-zz',
    ])('ignores malformed trace context %s', async (traceparent) => {
      const seen = captureSpawnEnv();
      const provider = new OpenCodeSDKProvider();
      await provider.callApi('Hello', contextWith(traceparent));
      expect(seen[0].OPENCODE_TRACEPARENT).toBeUndefined();
    });

    it('applies the rest of buildServerEnv to the spawn, not just the traceparent', async () => {
      const seen = captureSpawnEnv();
      const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

      await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

      // The SDK must inherit the computed CLI search path.
      expect(seen[0].PATH).toContain(path.join(os.homedir(), '.opencode', 'bin'));
    });

    it('preserves the Windows Path key and uses its delimiter with provider overrides', async () => {
      const delimiter = Object.getOwnPropertyDescriptor(path, 'delimiter')!;
      Object.defineProperty(path, 'delimiter', { ...delimiter, value: ';' });
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      mockProcessEnv({ PATH: undefined, Path: 'C:\\ambient' });
      const seen: Array<Record<string, string | undefined>> = [];
      mockCreateOpencode.mockImplementation(async (options) => {
        seen.push({ Path: process.env.Path, PATH: options.env.PATH });
        return {
          client: mockClient,
          server: { url: 'http://127.0.0.1:4096', close: mockServerClose },
        };
      });
      try {
        const provider = new OpenCodeSDKProvider({ env: { PATH: 'C:\\provider' } });
        await provider.callApi('Hello', contextWith(TRACEPARENT_A));
        expect(seen).toEqual([
          { Path: `${path.join(os.homedir(), '.opencode', 'bin')};C:\\provider`, PATH: undefined },
        ]);
        expect(process.env.Path).toBe('C:\\ambient');
      } finally {
        Object.defineProperty(path, 'delimiter', delimiter);
      }
    });

    it.each([undefined, 'C:\\provider'])(
      'collapses Windows env-file PATH aliases with provider path %s',
      async (providerPath) => {
        const { default: cliState } =
          await vi.importActual<typeof import('../../src/cliState')>('../../src/cliState');
        const delimiter = Object.getOwnPropertyDescriptor(path, 'delimiter')!;
        Object.defineProperty(path, 'delimiter', { ...delimiter, value: ';' });
        vi.spyOn(os, 'platform').mockReturnValue('win32');
        mockProcessEnv({ PATH: undefined, Path: 'C:\\ambient' });
        const seen = captureSpawnEnv();
        try {
          const provider = new OpenCodeSDKProvider({
            ...(providerPath ? { env: { PATH: providerPath } } : {}),
          });
          await cliState.withEnvFileOverrides({ PATH: 'C:\\file' }, () =>
            provider.callApi('Hello', contextWith(TRACEPARENT_A)),
          );
          const serverEnv = mockCreateOpencode.mock.calls[0][0].env;
          expect(Object.keys(serverEnv).filter((key) => key.toLowerCase() === 'path')).toEqual([
            'Path',
          ]);
          expect(serverEnv.Path).toBe(
            `${path.join(os.homedir(), '.opencode', 'bin')};${providerPath ?? 'C:\\file'}`,
          );
          expect(seen[0].Path).toBe(serverEnv.Path);
          expect(process.env.Path).toBe('C:\\ambient');
          expect(process.env.PATH).toBe(process.platform === 'win32' ? 'C:\\ambient' : undefined);
        } finally {
          Object.defineProperty(path, 'delimiter', delimiter);
        }
      },
    );

    it.each([undefined, 'provider-value'])(
      'collapses Windows credential aliases with provider override %s',
      async (providerValue) => {
        const { default: cliState } =
          await vi.importActual<typeof import('../../src/cliState')>('../../src/cliState');
        vi.spyOn(os, 'platform').mockReturnValue('win32');
        const restoreEnv = mockProcessEnv({
          openai_api_key: undefined,
          OPENAI_API_KEY: 'ambient-value',
        });
        const ambientEnv = { ...process.env };
        const seen = captureSpawnEnv();
        try {
          const provider = new OpenCodeSDKProvider({
            ...(providerValue ? { env: { OPENAI_API_KEY: providerValue } } : {}),
          });
          await cliState.withEnvFileOverrides({ openai_api_key: 'file-value' }, () =>
            provider.callApi('Hello', contextWith(TRACEPARENT_A)),
          );
          const serverEnv = mockCreateOpencode.mock.calls[0][0].env;
          expect(
            Object.keys(serverEnv).filter((key) => key.toUpperCase() === 'OPENAI_API_KEY'),
          ).toEqual(['OPENAI_API_KEY']);
          expect(serverEnv.OPENAI_API_KEY).toBe(providerValue ?? 'file-value');
          expect(seen[0].OPENAI_API_KEY).toBe(providerValue ?? 'file-value');
          expect(process.env).toEqual(ambientEnv);
        } finally {
          restoreEnv();
        }
      },
    );

    it.each(['provider', 'env-file'])(
      'rejects concurrent isolated reuse of a server with %s repository settings',
      async (source) => {
        const workspace = await import('../../src/providers/agentWorkspace');
        vi.spyOn(workspace, 'assertIsolatedWorkingDir').mockImplementation(
          (config) => config.working_dir === '/isolated',
        );
        const { default: cliState } =
          await vi.importActual<typeof import('../../src/cliState')>('../../src/cliState');
        const initialized = createDeferred<void>();
        const release = createDeferred<void>();
        mockCreateOpencode.mockImplementation(async () => {
          initialized.resolve();
          await release.promise;
          return {
            client: mockClient,
            server: { url: 'http://127.0.0.1:4096', close: mockServerClose },
          };
        });
        mockSessionCreate.mockRejectedValue(new Error('Session creation stopped by fixture'));
        const provider = new OpenCodeSDKProvider({
          config: { persist_sessions: true },
          ...(source === 'provider' ? { env: { GIT_DIR: '/ordinary/.git' } } : {}),
        });
        const run = async () => {
          const ordinary = provider.callApi('Hello', {
            ...contextWith(undefined),
            prompt: { raw: '', label: '', config: { working_dir: '/ordinary' } },
          });
          await initialized.promise;
          const isolated = expect(
            provider.callApi('Hello', {
              ...contextWith(undefined),
              prompt: { raw: '', label: '', config: { working_dir: '/isolated' } },
            }),
          ).rejects.toThrow('cannot isolate OpenCode');
          release.resolve();
          await Promise.all([
            isolated,
            expect(ordinary).resolves.toMatchObject({
              error: expect.stringContaining('Session creation stopped by fixture'),
            }),
          ]);
          expect(mockSessionCreate).toHaveBeenCalledTimes(1);
          expect(mockSessionPrompt).not.toHaveBeenCalled();
        };
        try {
          await cliState.withEnvFileOverrides(
            source === 'env-file' ? { GIT_DIR: '/ordinary/.git' } : {},
            run,
          );
        } finally {
          release.resolve();
          await provider.cleanup();
        }
      },
    );

    describe('restart_server_per_call', () => {
      it('restarts for a new traceparent and retains failed session deletions for cleanup', async () => {
        mockSessionCreate.mockResolvedValueOnce(createMockSessionResponse('retry-first'));
        mockSessionDelete.mockRejectedValueOnce(new Error('Temporary deletion failure'));
        const seen = captureSpawnEnv();
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const first = contextWith(TRACEPARENT_A);
        first.prompt.config = { working_dir: '/test/dir', workspace: 'original' };
        await provider.callApi('Test prompt', first);
        await provider.callApi('Test prompt', contextWith(TRACEPARENT_B));

        expect(mockCreateOpencode).toHaveBeenCalledTimes(2);
        expect(mockServerClose).toHaveBeenCalledTimes(1);
        expect(seen.map((entry) => entry.OPENCODE_TRACEPARENT)).toEqual([
          TRACEPARENT_A,
          TRACEPARENT_B,
        ]);

        await provider.cleanup();
        expect(mockSessionDelete).toHaveBeenCalledTimes(3);
        expect(mockSessionDelete.mock.calls[2][0]).toEqual({
          sessionID: 'retry-first',
          directory: '/test/dir',
          workspace: 'original',
        });
      });

      it('reuses the server when the traceparent is unchanged', async () => {
        captureSpawnEnv();
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));
        await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

        expect(mockCreateOpencode).toHaveBeenCalledTimes(1);
        expect(mockServerClose).not.toHaveBeenCalled();
      });

      it('does not restart when the flag is unset, leaving the boot traceparent in place', async () => {
        const seen = captureSpawnEnv();
        const provider = new OpenCodeSDKProvider(createAnthropicEnvOptions());

        await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));
        await provider.callApi('Test prompt', contextWith(TRACEPARENT_B));

        expect(mockCreateOpencode).toHaveBeenCalledTimes(1);
        expect(mockServerClose).not.toHaveBeenCalled();
        expect(seen.map((entry) => entry.OPENCODE_TRACEPARENT)).toEqual([TRACEPARENT_A]);
      });

      it('serializes concurrent calls so server swaps never interleave', async () => {
        const spawnedTraceparents: string[] = [];
        mockCreateOpencode.mockImplementation(async () => {
          spawnedTraceparents.push(process.env.OPENCODE_TRACEPARENT ?? 'none');
          return {
            client: mockClient,
            server: { url: 'http://127.0.0.1:4096', close: mockServerClose },
          };
        });

        // Keep the first prompt active while the second call queues.
        const firstPromptStarted = createDeferred<void>();
        const releaseFirstPrompt = createDeferred<void>();
        let promptCalls = 0;
        mockSessionPrompt.mockImplementation(async () => {
          promptCalls += 1;
          if (promptCalls === 1) {
            firstPromptStarted.resolve();
            await releaseFirstPrompt.promise;
          }
          return createMockPromptResponse([{ type: 'text', text: 'Test response' }]);
        });

        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        const calls = Promise.all([
          provider.callApi('Test prompt', contextWith(TRACEPARENT_A)),
          provider.callApi('Test prompt', contextWith(TRACEPARENT_B)),
        ]);

        await firstPromptStarted.promise;
        // The second call is still queued: it has neither booted its server nor prompted.
        expect(spawnedTraceparents).toEqual([TRACEPARENT_A]);
        expect(promptCalls).toBe(1);

        releaseFirstPrompt.resolve();
        await calls;

        expect(spawnedTraceparents).toEqual([TRACEPARENT_A, TRACEPARENT_B]);
        expect(mockServerClose).toHaveBeenCalledTimes(1);
      });

      it('keeps the original server when closing it for a new trace fails', async () => {
        captureSpawnEnv();
        mockServerClose.mockImplementationOnce(() => {
          throw new Error('Temporary close failure');
        });
        const provider = new OpenCodeSDKProvider({ config: { restart_server_per_call: true } });
        await provider.callApi('first', contextWith(TRACEPARENT_A));

        await expect(provider.callApi('second', contextWith(TRACEPARENT_B))).resolves.toMatchObject(
          {
            error: expect.stringContaining('Failed to stop the OpenCode server'),
          },
        );
        expect(mockCreateOpencode).toHaveBeenCalledOnce();
        expect(mockSessionPrompt).toHaveBeenCalledOnce();

        await provider.cleanup();
        expect(mockServerClose).toHaveBeenCalledTimes(2);
      });

      it('finishes session deletion before replacing the server for the next call', async () => {
        captureSpawnEnv();
        const deletionStarted = createDeferred<void>();
        const releaseDeletion = createDeferred<void>();
        mockSessionDelete.mockImplementationOnce(async () => {
          deletionStarted.resolve();
          await releaseDeletion.promise;
          return { data: true };
        });
        const provider = new OpenCodeSDKProvider({ config: { restart_server_per_call: true } });
        const first = provider.callApi('first', contextWith(TRACEPARENT_A));
        await deletionStarted.promise;
        const second = provider.callApi('second', contextWith(TRACEPARENT_B));
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(mockCreateOpencode).toHaveBeenCalledTimes(1);
          expect(mockServerClose).not.toHaveBeenCalled();
        } finally {
          releaseDeletion.resolve();
          await Promise.all([first, second]);
        }
        expect(mockCreateOpencode).toHaveBeenCalledTimes(2);
      });

      it('warns once when the flag is set but calls carry no trace context', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        captureSpawnEnv();
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('first', contextWith(undefined));
        await provider.callApi('second', contextWith(TRACEPARENT_ZERO));

        const warnings = warnSpy.mock.calls.filter((call) =>
          String(call[0] ?? '').includes('has no valid trace context'),
        );
        expect(warnings).toHaveLength(1);
      });

      it('does not warn when the call carries a usable traceparent', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        captureSpawnEnv();
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));

        const warnings = warnSpy.mock.calls.filter((call) =>
          String(call[0] ?? '').includes('has no valid trace context'),
        );
        expect(warnings).toHaveLength(0);
      });

      it('bypasses the response cache so every call produces spans', async () => {
        enableCache();
        try {
          captureSpawnEnv();
          const provider = new OpenCodeSDKProvider({
            config: { restart_server_per_call: true },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt', contextWith(TRACEPARENT_A));
          await provider.callApi('Test prompt', contextWith(TRACEPARENT_B));

          expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
        } finally {
          disableCache();
        }
      });

      it.each([false, true])('rejects a prompt override of restart mode %s', async (enabled) => {
        const provider = new OpenCodeSDKProvider({ config: { restart_server_per_call: enabled } });
        const context = contextWith(TRACEPARENT_A);
        context.prompt.config = { restart_server_per_call: !enabled };
        await expect(provider.callApi('Hello', context)).rejects.toThrow(
          'restart_server_per_call is provider-level configuration',
        );
        expect(mockCreateOpencode).not.toHaveBeenCalled();
      });

      it('rejects a fixed port before spawning a server that cannot safely restart', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true, port: 4096 },
        });
        await expect(provider.callApi('Hello', contextWith(TRACEPARENT_A))).rejects.toThrow(
          'requires an automatically assigned port',
        );
        expect(mockCreateOpencode).not.toHaveBeenCalled();
      });

      it('allows port zero for automatically assigned ports', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true, port: 0 },
        });
        await provider.callApi('Hello', contextWith(TRACEPARENT_A));
        expect(mockCreateOpencode).toHaveBeenCalledWith(expect.objectContaining({ port: 0 }));
      });

      it('rejects baseUrl, which promptfoo cannot restart', async () => {
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true, baseUrl: 'http://127.0.0.1:4096' },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt', contextWith(TRACEPARENT_A))).rejects.toThrow(
          'cannot be combined with baseUrl',
        );
        expect(mockCreateOpencode).not.toHaveBeenCalled();
      });

      it.each([
        ['persist_sessions', { persist_sessions: true }],
        ['session_id', { session_id: 'session-abc' }],
        ['parent_session_id', { parent_session_id: 'parent-abc' }],
      ])('rejects %s, whose state a restart would discard', async (name, extra) => {
        const provider = new OpenCodeSDKProvider({
          config: { restart_server_per_call: true, ...extra },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt', contextWith(TRACEPARENT_A))).rejects.toThrow(
          name,
        );
        expect(mockCreateOpencode).not.toHaveBeenCalled();
      });
    });
  });
});
