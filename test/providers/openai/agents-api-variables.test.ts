import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiAgentsApiProvider } from '../../../src/providers/openai/agents-api';
import { fetchWithRetries } from '../../../src/util/fetch/index';
import { mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithRetries: vi.fn(),
}));

vi.mock('../../../src/providers/tracing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/providers/tracing')>();
  return { ...actual, withGenAISpan: vi.fn(actual.withGenAISpan) };
});

const usage = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 5 },
};

/** Replace one count, including the cached and reasoning counts nested in usage details. */

const session = { id: 'sess_test', status: 'idle', agent: { model: 'gpt-6-astra' }, usage };
const turn = { id: 'turn_test', status: 'completed', subagent_id: null, usage };
const message = {
  id: 'msg_final',
  type: 'message',
  role: 'assistant',
  phase: 'final_answer',
  status: 'completed',
  turn_id: turn.id,
  content: [{ type: 'output_text', text: '42' }],
};
const page = (data: unknown[], more = false, lastId: string | null = null) => ({
  data,
  has_more: more,
  last_id: lastId,
});
const json = (data: unknown) => new Response(JSON.stringify(data));

function defaultResponse(pathname: string, method?: string) {
  if (method === 'DELETE') {
    return json({ deleted: true });
  }
  if (pathname.endsWith('/turns/turn_test')) {
    return json(turn);
  }
  if (pathname.endsWith('/turns')) {
    return json(page([turn]));
  }
  if (pathname.endsWith('/subagents')) {
    return json(page([]));
  }
  if (pathname.endsWith('/items')) {
    return json(page([message]));
  }
  return json(session);
}

describe('OpenAiAgentsApiProvider', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    // Endpoint and organization overrides from the outer shell would change URLs and headers.
    restoreEnv = mockProcessEnv({
      OPENAI_API_KEY: undefined,
      OPENAI_API_HOST: undefined,
      OPENAI_API_BASE_URL: undefined,
      OPENAI_BASE_URL: undefined,
      OPENAI_ORGANIZATION: undefined,
    });
    vi.mocked(fetchWithRetries).mockReset();
    vi.mocked(fetchWithRetries).mockImplementation(async (url, options) =>
      defaultResponse(new URL(String(url)).pathname, options?.method),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    restoreEnv();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function provider(
    config: NonNullable<ConstructorParameters<typeof OpenAiAgentsApiProvider>[1]>['config'] = {},
  ) {
    return new OpenAiAgentsApiProvider('', { config: { apiKey: 'test-key', ...config } });
  }

  it('renders variables in JSON-looking config keys', async () => {
    await provider({ agent: { instructions: '{"{{role}}":"x"}' } }).callApi('hi', {
      vars: { role: 'researcher' },
      prompt: { raw: 'hi', label: 'test' },
    });

    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent: { instructions: '{"researcher":"x"}' },
    });
  });

  it('renders config values whose macro analysis is indeterminate', async () => {
    await provider({
      agent: {
        instructions:
          '{% macro h(x=topic) %}{{x}}{% endmacro %}{% set args=[] %}{{h.apply(0,args)}}',
      },
    }).callApi('hi', {
      vars: { topic: 'ready' },
      prompt: { raw: 'hi', label: 'test' },
    });

    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent: { instructions: 'ready' },
    });
  });

  it('preserves invalid template literals in config values when a variable name occurs outside braces', async () => {
    const command = "docker inspect -f '{{.State.Running}}' app";
    await provider({
      agent: { instructions: 'Use {{app}}' },
      environment: { type: 'openai_hosted', setup_commands: [{ command }] },
    }).callApi('hi', {
      vars: { app: 'web' },
      prompt: { raw: 'hi', label: 'test' },
    });

    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent: { instructions: 'Use web' },
      environment: { setup_commands: [{ command }] },
    });
  });
});
