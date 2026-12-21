import { afterEach, beforeEach, describe, expect, it, Mocked, vi } from 'vitest';
import WebSocket from 'ws';
import { importModule } from '../../../src/esm';
import { GoogleLiveProvider } from '../../../src/providers/google/live';
import { getGoogleAccessToken } from '../../../src/providers/google/util';
import {
  isPrivateRangeGuardContextActive,
  withPrivateRangeGuard,
} from '../../../src/util/fetch/guardContext';
import * as fetchModule from '../../../src/util/fetch/index';

const createTextLiveOptions = () => ({
  config: {
    generationConfig: createTextResponseModalities(),
    timeoutMs: 500,
    apiKey: 'test-api-key',
  },
});

const createTextResponseModalities = () => ({
  response_modalities: ['text'],
});

const mockFetchWithProxy = vi.mocked(fetchModule.fetchWithProxy);

const originalSetTimeout = global.setTimeout;
// Mock Python startup delays during each test, then restore the global timer.
const mockSetTimeout = vi.fn((callback: any, delay?: number, ...args: any[]) => {
  // For delays of 1000ms (Python startup), execute immediately
  if (delay === 1000) {
    return originalSetTimeout(callback, 0, ...args);
  }
  // For other delays, use the original setTimeout
  return originalSetTimeout(callback, delay, ...args);
});

vi.mock('ws');
vi.mock('../../../src/esm', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    importModule: vi.fn(),
  };
});
vi.mock('../../../src/python/pythonUtils', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    validatePythonPath: vi.fn().mockImplementation(async function (pythonPath) {
      return pythonPath;
    }),
  };
});
vi.mock('child_process', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    spawn: vi.fn(() => ({
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn((event, callback) => {
        if (event === 'close') {
          // Use immediate callback instead of setTimeout
          setImmediate(callback);
        }
      }),
      kill: vi.fn(),
      killed: false,
    })),
  };
});
vi.mock('../../../src/util/fetch/index', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    fetchWithProxy: vi.fn(),
  };
});
vi.mock('../../../src/providers/google/util', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    // Mock getGoogleAccessToken to return undefined (no OAuth2 credentials)
    // This prevents the test from actually trying to authenticate with Google
    getGoogleAccessToken: vi.fn().mockResolvedValue(undefined),
  };
});

const mockImportModule = vi.mocked(importModule);

// Faster message simulation helpers - use setImmediate instead of setTimeout
const simulateMessage = (mockWs: Mocked<WebSocket>, simulated_data: any) => {
  setImmediate(() => {
    mockWs.onmessage?.({
      data: JSON.stringify(simulated_data),
    } as WebSocket.MessageEvent);
  });
};

const simulatePartsMessage = (mockWs: Mocked<WebSocket>, simulated_parts: any) => {
  simulateMessage(mockWs, { serverContent: { modelTurn: { parts: simulated_parts } } });
};

const simulateTextMessage = (mockWs: Mocked<WebSocket>, simulated_text: string) => {
  simulatePartsMessage(mockWs, [{ text: simulated_text }]);
};

const simulateSetupMessage = (mockWs: Mocked<WebSocket>) => {
  simulateMessage(mockWs, { setupComplete: {} });
};

const simulateCompletionMessage = (mockWs: Mocked<WebSocket>) => {
  simulateMessage(mockWs, { serverContent: { turnComplete: true } });
};

describe('GoogleLiveProvider', () => {
  const createRespondingSocket = (text?: string, complete = true) =>
    function () {
      setImmediate(() => {
        mockWs.onopen?.({ type: 'open', target: mockWs } as WebSocket.Event);
        simulateSetupMessage(mockWs);
        if (text !== undefined) {
          simulateTextMessage(mockWs, text);
        }
        if (complete) {
          simulateCompletionMessage(mockWs);
        }
      });
      return mockWs;
    };

  let mockWs: Mocked<WebSocket>;
  let provider: GoogleLiveProvider;

  beforeEach(async () => {
    global.setTimeout = mockSetTimeout as unknown as typeof setTimeout;
    mockSetTimeout.mockClear();

    // Reset mocks that hold call history or implementations across tests so
    // shuffled-order runs see a clean slate. clearAllMocks in afterEach clears
    // call history but preserves implementations, and async work scheduled by
    // a prior test can still record calls before the next test runs.
    mockFetchWithProxy.mockReset();
    mockImportModule.mockReset();
    vi.mocked(getGoogleAccessToken).mockReset().mockResolvedValue(undefined);

    const spawnMock = vi.mocked((await import('child_process')).spawn);
    spawnMock.mockReset();
    spawnMock.mockImplementation(
      () =>
        ({
          stdout: { on: vi.fn() },
          stderr: { on: vi.fn() },
          on: vi.fn((event, callback) => {
            if (event === 'close') {
              setImmediate(callback);
            }
          }),
          kill: vi.fn(),
          killed: false,
        }) as any,
    );

    mockWs = {
      on: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      onmessage: vi.fn(),
      onerror: vi.fn(),
      onopen: vi.fn(),
    } as unknown as Mocked<WebSocket>;

    vi.mocked(WebSocket).mockImplementation(function () {
      return mockWs;
    });

    // Reset validatePythonPath mock for each test
    vi.mocked(
      (await import('../../../src/python/pythonUtils')).validatePythonPath,
    ).mockImplementation(async function (pythonPath: string) {
      return pythonPath;
    });

    provider = new GoogleLiveProvider('gemini-2.0-flash-exp', createTextLiveOptions());
  });

  afterEach(() => {
    vi.useRealTimers();
    global.setTimeout = originalSetTimeout;
    vi.clearAllMocks();
  });

  it('checks stateful tool overrides before looking up Python or opening a socket', async () => {
    const options = createTextLiveOptions();
    const stubApi = { url: 'https://192.0.2.15/tools/' };
    const target = new GoogleLiveProvider('fixture', {
      config: { ...options.config, functionToolStatefulApi: stubApi },
    });
    const { validatePythonPath } = await import('../../../src/python/pythonUtils');
    vi.mocked(validatePythonPath).mockClear();

    for (const functionToolStatefulApi of [
      { ...stubApi, file: 'fixture-worker.py', pythonExecutable: 'fixture-python' },
      { url: 'http://127.0.0.1/tools/' },
    ]) {
      await expect(
        withPrivateRangeGuard(() =>
          target.callApi('sample', {
            prompt: { raw: 'sample', label: 'test', config: { functionToolStatefulApi } },
            vars: {},
          }),
        ),
      ).rejects.toThrow('PROMPTFOO_BLOCK_PRIVATE_RANGES');
    }
    expect(validatePythonPath).not.toHaveBeenCalled();
    expect((await import('child_process')).spawn).not.toHaveBeenCalled();
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it.each(['{# fixture #}', '{% if false %}{% endif %}', 'file://missing-tool.cjs:finish'])(
    'refuses an overridden callback before connecting in guarded diagnostics',
    async (callback) => {
      await expect(
        withPrivateRangeGuard(() =>
          provider.callApi('sample', {
            prompt: {
              raw: 'sample',
              label: 'test',
              config: { functionToolCallbacks: { finish: callback } },
            },
            vars: {},
          }),
        ),
      ).rejects.toThrow('PROMPTFOO_BLOCK_PRIVATE_RANGES');
      expect(WebSocket).not.toHaveBeenCalled();
      expect(mockImportModule).not.toHaveBeenCalled();
    },
  );

  it('uses the guarded transport for an inherited URL-only stateful API', async () => {
    const target = new GoogleLiveProvider('fixture', {
      config: {
        ...createTextLiveOptions().config,
        functionToolStatefulApi: { url: 'https://192.0.2.15/tools/' },
      },
    });
    vi.mocked(WebSocket).mockImplementation(createRespondingSocket('sample'));
    mockFetchWithProxy.mockImplementation(async () => {
      expect(isPrivateRangeGuardContextActive()).toBe(true);
      return Response.json({ count: 1 });
    });
    const result = await withPrivateRangeGuard(() =>
      target.callApi('test', {
        prompt: { raw: 'test', label: 'sample', config: { timeoutMs: 500 } },
        vars: {},
      }),
    );

    expect(result.output).toMatchObject({ text: 'sample', statefulApiState: { count: 1 } });
    expect(mockFetchWithProxy).toHaveBeenCalledWith(
      'https://192.0.2.15/tools/get_state',
      expect.anything(),
    );
    expect((await import('child_process')).spawn).not.toHaveBeenCalled();
  });
});
