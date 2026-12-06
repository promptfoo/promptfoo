import { devNull } from 'node:os';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createCache } from 'cache-manager';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import {
  AWS_BEDROCK_MODELS,
  AwsBedrockCompletionProvider,
  addConfigParam,
  BEDROCK_MODEL,
  coerceStrToNum,
  getHandlerForModel,
  getLlamaModelHandler,
  LlamaVersion,
  parseValue,
} from '../../../src/providers/bedrock/index';
import { createChatMessage, createChatUsage } from '../../factories/literalFixtures';
import { mockProcessEnv } from '../../util/utils';

import type { BedrockOptions } from '../../../src/providers/bedrock/base';
import type {
  BedrockAI21GenerationOptions,
  BedrockOpenAIGenerationOptions,
  IBedrockModel,
} from '../../../src/providers/bedrock/index';

const createMistralUsageCheck = (modelHandler: IBedrockModel) => async () => {
  const mockResponse = createMistralChatResponse();

  const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
  expect(result).toEqual({
    prompt: 30,
    completion: 45,
    total: 75,
    numRequests: 1,
  });
};

const createMistralChatResponse = () => ({
  id: 'b8f7363d-4aed-42cf-879a-7a8db4f37be3',
  object: 'chat.completion',
  created: 1743034280,
  model: 'mistral-large-2407',
  choices: [
    {
      index: 0,
      message: createChatMessage('assistant', 'Test response'),
      finish_reason: 'stop',
    },
  ],
  prompt_tokens: 30,
  completion_tokens: 45,
});

const createChatResponse = (
  content: string = '<reasoning>Think think</reasoning>The answer is 42.',
) => ({
  choices: [
    {
      message: {
        content,
      },
    },
  ],
});

const createCompletionUsage = () => ({
  usage: createChatUsage(25, 50, 75),
});

const createThinkTaggedCompletionResponse = () => ({
  choices: [
    {
      text: '<think>Let me think about this problem...</think>\nThe answer is 42.',
    },
  ],
});

const RETIRED_BEDROCK_MODEL_IDS = [
  'anthropic.claude-sonnet-4-20250514-v1:0',
  'amazon.titan-text-express-v1',
  'amazon.titan-text-lite-v1',
  'amazon.titan-text-premier-v1:0',
  'anthropic.claude-3-opus-20240229-v1:0',
  'anthropic.claude-opus-4-20250514-v1:0',
  'anthropic.claude-3-5-haiku-20241022-v1:0',
  'anthropic.claude-instant-v1',
  'anthropic.claude-v1',
  'anthropic.claude-v2',
  'anthropic.claude-v2:1',
  'cohere.command-text-v14',
  'cohere.command-light-text-v14',
  'meta.llama2-13b-chat-v1',
  'meta.llama2-70b-chat-v1',
] as const;

const plain3 =
  '<|begin_of_text|><|start_header_id|>user<|end_header_id|>\n\nHi<|eot_id|><|start_header_id|>assistant<|end_header_id|>';
const plain4 =
  '<|begin_of_text|><|header_start|>user<|header_end|>\n\nHi<|eot|><|header_start|>assistant<|header_end|>';

const opaqueArn = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/team-a';
const claude = 'us.anthropic.claude-3-7-sonnet-20250219-v1:0';
const gptOss = 'openai.gpt-oss-120b-1:0';
const profileCredentials = { accessKeyId: 'team-key', secretAccessKey: 'team-secret' };
const fromSSO = vi.hoisted(() => vi.fn());
vi.mock('../../../src/telemetry');
vi.mock('@aws-sdk/credential-provider-sso', () => ({ fromSSO }));

const chatResponse = (content: string) => ({ choices: [{ message: { content } }] });

aroundEach((run) => cache.withCacheEnabled(false, run));
afterEach(() => vi.restoreAllMocks());

const send = vi.fn<NodeHttpHandler['handle']>();
const credentials = {
  accessKeyId: 'account-key',
  secretAccessKey: 'secret',
  sessionToken: 'session',
};
const provider = (config: BedrockOptions = {}, model = claude) =>
  new AwsBedrockCompletionProvider(model, { config });

function reply(payload: unknown) {
  return {
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload)),
    },
  };
}

const body = () => JSON.parse(String(send.mock.lastCall![0].body));
const context = (config: Record<string, unknown>) => ({
  prompt: { raw: 'Hi', label: 'test', config },
  vars: { city: 'Lima' },
});

function useCache(memory = createCache(), cacheModule = cache) {
  vi.spyOn(cacheModule, 'getCache').mockReturnValue(memory);
  vi.spyOn(cacheModule, 'isCacheEnabled').mockReturnValue(true);
  return memory;
}

beforeEach(() => {
  send.mockReset().mockResolvedValue(reply({ content: [{ type: 'text', text: 'Hello' }] }));
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);

  fromSSO.mockReset().mockReturnValue(async () => profileCredentials);
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'ambient-key',
      AWS_SECRET_ACCESS_KEY: 'ambient-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
    },
    { clearPrefixes: ['AWS_', 'MISTRAL_'] },
  );
});

async function invoke(
  model: string,
  payload: object,
  config: Record<string, unknown> = {},
  prompt = 'Hi',
) {
  send.mockResolvedValueOnce(reply(payload));
  const client = await loadApiProvider('bedrock:' + model, { options: { config } });
  const modelId = model.replace(/^completion:/, '');
  expect(client.id()).toBe('bedrock:' + modelId);
  const result = await client.callApi(prompt);
  expect(result.error, model).toBeUndefined();
  expect(decodeURIComponent(send.mock.lastCall![0].path)).toBe('/model/' + modelId + '/invoke');
  return result;
}

async function request(model: string, config: Record<string, unknown> = {}, prompt = 'Hi') {
  const result = await provider(config, model).callApi(prompt);
  expect(result.error).toBeUndefined();
  return body();
}

describe('BEDROCK_MODEL AI21', () => {
  const modelHandler = BEDROCK_MODEL.AI21;

  it('should include AI21-specific parameters', async () => {
    const config: BedrockAI21GenerationOptions = {
      region: 'us-east-1',
      max_tokens: 100,
      temperature: 0.7,
      top_p: 0.9,
      stop: ['END'],
      frequency_penalty: 0.5,
      presence_penalty: 0.3,
    };

    const prompt = 'Write a short story about a robot.';
    const params = await modelHandler.params(config, prompt);

    expect(params).toEqual({
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 100,
      temperature: 0.7,
      top_p: 0.9,
      stop: ['END'],
      frequency_penalty: 0.5,
      presence_penalty: 0.3,
    });
  });

  it('should use default values when config is not provided', async () => {
    const config = {};
    const prompt = 'Tell me a joke.';

    const params = await modelHandler.params(config, prompt);

    expect(params).toEqual({
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      top_p: 1.0,
    });
  });

  it('should handle output correctly', async () => {
    const mockResponse = {
      choices: [{ message: { content: 'This is a test response.' } }],
    };
    expect(modelHandler.output({}, mockResponse)).toBe('This is a test response.');
  });

  it('should throw an error for API errors', async () => {
    const mockErrorResponse = { error: 'API Error' };
    expect(() => modelHandler.output({}, mockErrorResponse)).toThrow('AI21 API error: API Error');
  });
});

describe('BEDROCK_MODEL TITAN_TEXT', () => {
  const modelHandler = BEDROCK_MODEL.TITAN_TEXT;

  it('should extract outputText from the first result', () => {
    const mockResponse = { results: [{ outputText: 'This is a test response.' }] };
    expect(modelHandler.output({}, mockResponse)).toBe('This is a test response.');
  });

  it('should return undefined when results are missing instead of throwing', () => {
    expect(modelHandler.output({}, {})).toBeUndefined();
    expect(modelHandler.output({}, { results: [] })).toBeUndefined();
  });
});

describe('BEDROCK_MODEL COHERE_COMMAND', () => {
  const modelHandler = BEDROCK_MODEL.COHERE_COMMAND;

  it('should extract text from the first generation', () => {
    const mockResponse = { generations: [{ text: 'This is a test response.' }] };
    expect(modelHandler.output({}, mockResponse)).toBe('This is a test response.');
  });

  it('should return undefined when generations are missing instead of throwing', () => {
    expect(modelHandler.output({}, {})).toBeUndefined();
    expect(modelHandler.output({}, { generations: [] })).toBeUndefined();
  });
});

describe('addConfigParam', () => {
  it('should add config value if provided', async () => {
    const params: any = {};
    addConfigParam(params, 'key', 'configValue');
    expect(params.key).toBe('configValue');
  });

  it('should add env value if config value is not provided', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: 'envValue' });
    addConfigParam(params, 'key', undefined, process.env.TEST_ENV_KEY);
    expect(params.key).toBe('envValue');
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });

  it('should add default value if neither config nor env value is provided', async () => {
    const params: any = {};
    addConfigParam(params, 'key', undefined, undefined, 'defaultValue');
    expect(params.key).toBe('defaultValue');
  });

  it('should prioritize config value over env and default values', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: 'envValue' });
    addConfigParam(params, 'key', 'configValue', process.env.TEST_ENV_KEY, 'defaultValue');
    expect(params.key).toBe('configValue');
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });

  it('should prioritize env value over default value if config value is not provided', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: 'envValue' });
    addConfigParam(params, 'key', undefined, process.env.TEST_ENV_KEY, 'defaultValue');
    expect(params.key).toBe('envValue');
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });

  it('should parse env value if default value is a number', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: '42' });
    addConfigParam(params, 'key', undefined, process.env.TEST_ENV_KEY, 0);
    expect(params.key).toBe(42);
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });

  it('should handle undefined config, env, and default values gracefully', async () => {
    const params: any = {};
    addConfigParam(params, 'key', undefined, undefined, undefined);
    expect(params.key).toBeUndefined();
  });

  it('should correctly parse non-number string values', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: 'nonNumberString' });
    addConfigParam(params, 'key', undefined, process.env.TEST_ENV_KEY, 0);
    expect(params.key).toBe(0);
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });

  it('should correctly parse empty string values', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: '' });
    addConfigParam(params, 'key', undefined, process.env.TEST_ENV_KEY, 'defaultValue');
    expect(params.key).toBe('');
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });

  it('should handle env value not set', async () => {
    const params: any = {};
    addConfigParam(params, 'key', undefined, process.env.UNSET_ENV_KEY, 'defaultValue');
    expect(params.key).toBe('defaultValue');
  });

  it('should handle config values that are objects', async () => {
    const params: any = {};
    const configValue = { nestedKey: 'nestedValue' };
    addConfigParam(params, 'key', configValue);
    expect(params.key).toEqual(configValue);
  });

  it('should handle config values that are arrays', async () => {
    const params: any = {};
    const configValue = ['value1', 'value2'];
    addConfigParam(params, 'key', configValue);
    expect(params.key).toEqual(configValue);
  });

  it('should handle special characters in env values', async () => {
    const params: any = {};
    mockProcessEnv({ TEST_ENV_KEY: '!@#$%^&*()_+' });
    addConfigParam(params, 'key', undefined, process.env.TEST_ENV_KEY, 'defaultValue');
    expect(params.key).toBe('!@#$%^&*()_+');
    mockProcessEnv({ TEST_ENV_KEY: undefined });
  });
});

describe('parseValue', () => {
  it('should return the original value if defaultValue is not a number', async () => {
    expect(parseValue('stringValue', 'defaultValue')).toBe('stringValue');
  });

  it('should return parsed float value if defaultValue is a number', async () => {
    expect(parseValue('42.5', 0)).toBe(42.5);
  });

  it('should return NaN for non-numeric strings if defaultValue is a number', async () => {
    expect(parseValue('notANumber', 0)).toBe(0);
  });

  it('should return 0 for an empty string if defaultValue is a number', async () => {
    expect(parseValue('', 0)).toBe(0);
  });

  it('should return null for a null value if defaultValue is not a number', async () => {
    expect(parseValue(null as never, 'defaultValue')).toBeNull();
  });

  it('should return undefined for an undefined value if defaultValue is not a number', async () => {
    expect(parseValue(undefined as never, 'defaultValue')).toBeUndefined();
  });
});

describe('BEDROCK_MODEL AMAZON_NOVA', () => {
  const modelHandler = BEDROCK_MODEL.AMAZON_NOVA;

  it.each([
    ['canonical config', { maxTokens: 256 }, '512', 256],
    ['legacy config', { max_new_tokens: 128 }, '512', 128],
    ['canonical and legacy config', { maxTokens: 256, max_new_tokens: 128 }, '512', 256],
    ['environment default', {}, '512', 512],
    ['no token limit', {}, undefined, undefined],
  ] as const)(
    'normalizes the token limit from %s',
    async (_name, interfaceConfig, env, expected) => {
      const restoreEnv = mockProcessEnv(
        { AWS_BEDROCK_MAX_TOKENS: env },
        { clearPrefixes: ['AWS_BEDROCK_'] },
      );
      try {
        const params = await modelHandler.params({ interfaceConfig }, 'Hello');
        expect(params.inferenceConfig).not.toHaveProperty('max_new_tokens');
        if (expected === undefined) {
          expect(params.inferenceConfig).not.toHaveProperty('maxTokens');
        } else {
          expect(params.inferenceConfig.maxTokens).toBe(expected);
        }
      } finally {
        restoreEnv();
      }
    },
  );

  it('should format system message correctly when using JSON array input', async () => {
    const config = {};
    const prompt = JSON.stringify([
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'Hello!' },
    ]);

    const params = await modelHandler.params(config, prompt);

    expect(params).toEqual({
      messages: [
        {
          role: 'user',
          content: [{ text: 'Hello!' }],
        },
      ],
      system: [{ text: 'You are a helpful assistant.' }],
      inferenceConfig: {
        temperature: 0,
      },
    });
  });

  it('should handle messages without system prompt', async () => {
    const config = {};
    const prompt = JSON.stringify([
      { role: 'user', content: 'Hello!' },
      { role: 'assistant', content: 'Hi there!' },
    ]);

    const params = await modelHandler.params(config, prompt);

    expect(params).toEqual({
      messages: [
        {
          role: 'user',
          content: [{ text: 'Hello!' }],
        },
        {
          role: 'assistant',
          content: [{ text: 'Hi there!' }],
        },
      ],
      inferenceConfig: {
        temperature: 0,
      },
    });
    expect(params.system).toBeUndefined();
  });

  it('should handle complex message content arrays', async () => {
    const config = {};
    const prompt = JSON.stringify([
      { role: 'system', content: 'You are a helpful assistant.' },
      {
        role: 'user',
        content: [
          { text: 'What is this image?' },
          {
            image: {
              format: 'jpeg',
              source: {
                bytes: 'base64_encoded_image',
              },
            },
          },
        ],
      },
    ]);

    const params = await modelHandler.params(config, prompt);

    expect(params).toEqual({
      messages: [
        {
          role: 'user',
          content: [
            { text: 'What is this image?' },
            {
              image: {
                format: 'jpeg',
                source: {
                  bytes: 'base64_encoded_image',
                },
              },
            },
          ],
        },
      ],
      system: [{ text: 'You are a helpful assistant.' }],
      inferenceConfig: {
        temperature: 0,
      },
    });
  });

  it('should handle invalid JSON gracefully', async () => {
    const config = {};
    const prompt = 'Invalid JSON';

    const params = await modelHandler.params(config, prompt);

    expect(params).toEqual({
      messages: [
        {
          role: 'user',
          content: [{ text: 'Invalid JSON' }],
        },
      ],
      inferenceConfig: {
        temperature: 0,
      },
    });
  });
});

describe('BEDROCK_MODEL MISTRAL', () => {
  const modelHandler = BEDROCK_MODEL.MISTRAL;

  describe('params', () => {
    it('should include Mistral-specific parameters', async () => {
      const config = {
        max_tokens: 200,
        temperature: 0.7,
        top_p: 0.9,
        top_k: 50,
      };
      const prompt = 'What is the capital of France?';
      const stop = ['END'];

      const params = await modelHandler.params(config, prompt, stop);

      expect(params).toEqual({
        prompt,
        stop,
        max_tokens: 200,
        temperature: 0.7,
        top_p: 0.9,
        top_k: 50,
      });
    });

    it('should use default values when config is not provided', async () => {
      const config = {};
      const prompt = 'Hello, how are you?';
      const stop: string[] = [];

      const params = await modelHandler.params(config, prompt, stop);

      // top_k is intentionally omitted: the Bedrock Mistral InvokeModel API validates
      // `top_k >= 1` and rejects `top_k: 0` with a ValidationException, so there is no safe
      // hardcoded default — let the model use its own.
      expect(params).toEqual({
        prompt,
        stop,
        max_tokens: 1024,
        temperature: 0,
        top_p: 1,
      });
      expect(params).not.toHaveProperty('top_k');
    });
  });

  describe('output', () => {
    it('should extract output from outputs[0].text format', async () => {
      const mockResponse = {
        outputs: [{ text: 'This is a test response.' }],
      };

      expect(modelHandler.output({}, mockResponse)).toBe('This is a test response.');
    });

    it('should return undefined for unrecognized formats', async () => {
      const mockResponse = { something: 'else' };

      const result = modelHandler.output({}, mockResponse);
      expect(result).toBeUndefined();
    });
  });

  describe('tokenUsage', () => {
    it('should use explicit token usage when available', async () => {
      const mockResponse = createCompletionUsage();

      const result = modelHandler.tokenUsage!(mockResponse, 'Some input text');

      expect(result).toEqual({
        prompt: 25,
        completion: 50,
        total: 75,
        numRequests: 1,
      });
    });

    it('should return undefined token counts when not provided by the API', async () => {
      const mockResponse = {
        outputs: [{ text: 'This is a test response with several words to estimate tokens.' }],
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'What is the capital of France?');

      // Verify structure with undefined values
      expect(result).toHaveProperty('prompt', undefined);
      expect(result).toHaveProperty('completion', undefined);
      expect(result).toHaveProperty('total', undefined);
      expect(result).toHaveProperty('numRequests', 1);
    });
  });
});

describe('BEDROCK_MODEL OPENAI', () => {
  const modelHandler = BEDROCK_MODEL.OPENAI;

  describe('params', () => {
    it('should include OpenAI-specific parameters', async () => {
      const config: BedrockOpenAIGenerationOptions = {
        region: 'us-east-1',
        max_completion_tokens: 150,
        temperature: 0.8,
        top_p: 0.95,
        frequency_penalty: 0.2,
        presence_penalty: 0.1,
        stop: ['END', 'STOP'],
      };
      const prompt = 'What is artificial intelligence?';
      const stop = ['FINISH'];

      const params = await modelHandler.params(config, prompt, stop);

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'What is artificial intelligence?' }],
        max_completion_tokens: 150,
        temperature: 0.8,
        top_p: 0.95,
        frequency_penalty: 0.2,
        presence_penalty: 0.1,
        stop: ['FINISH'], // stop parameter takes precedence
      });
    });

    it('should use config.stop when stop parameter is not provided', async () => {
      const config = {
        stop: ['CONFIG_END'],
        temperature: 0.5,
      };
      const prompt = 'Test prompt';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'Test prompt' }],
        temperature: 0.5,
        top_p: 1.0,
        stop: ['CONFIG_END'],
      });
    });

    it('should use default values when config is not provided', async () => {
      const config = {};
      const prompt = 'Hello, how are you?';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'Hello, how are you?' }],
        temperature: 0.1,
        top_p: 1.0,
      });
    });

    it('should handle JSON message array input', async () => {
      const config = { temperature: 0.7 };
      const prompt = JSON.stringify([
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'What is machine learning?' },
      ]);

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'What is machine learning?' },
        ],
        temperature: 0.7,
        top_p: 1.0,
      });
    });

    it('should pass reasoning_effort as a native parameter without modifying messages', async () => {
      const config = {
        temperature: 0.7,
        reasoning_effort: 'high' as const,
      };
      const prompt = 'Test prompt';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'Test prompt' }],
        temperature: 0.7,
        top_p: 1.0,
        reasoning_effort: 'high',
      });
    });

    it('should keep an existing system message intact when reasoning_effort is set', async () => {
      const config = {
        temperature: 0.7,
        reasoning_effort: 'medium' as const,
      };
      const prompt = JSON.stringify([
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'What is machine learning?' },
      ]);

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'What is machine learning?' },
        ],
        temperature: 0.7,
        top_p: 1.0,
        reasoning_effort: 'medium',
      });
    });

    it('should forward the configured reasoning_effort verbatim', async () => {
      const config = {
        reasoning_effort: 'low' as const,
      };
      const prompt = 'Test prompt';

      const params = await modelHandler.params(config, prompt);

      expect(params.reasoning_effort).toBe('low');
    });

    it('should not include reasoning_effort when it is not specified', async () => {
      const config = { temperature: 0.5 };
      const prompt = 'Test prompt';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'Test prompt' }],
        temperature: 0.5,
        top_p: 1.0,
      });
      expect(params).not.toHaveProperty('reasoning_effort');
    });
  });

  describe('output', () => {
    it('should extract output from OpenAI chat completion format', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              content: 'This is a test response from OpenAI model.',
            },
          },
        ],
      };

      expect(modelHandler.output({}, mockResponse)).toBe(
        'This is a test response from OpenAI model.',
      );
    });

    it('should return the model output verbatim by default (reasoning preserved for assertions/red-team)', async () => {
      // An eval framework must not hide application-visible content by default. The raw
      // <reasoning>...</reasoning> block the API returned stays in `output` unless the user
      // explicitly opts into a transformation via showThinking.
      const mockResponse = createChatResponse();

      expect(modelHandler.output({}, mockResponse)).toBe(
        '<reasoning>Think think</reasoning>The answer is 42.',
      );
    });

    it('should strip the <reasoning> block when showThinking is false (parity with the openai: providers)', async () => {
      const mockResponse = createChatResponse();

      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe('The answer is 42.');
    });

    it('should surface reasoning as Thinking: when showThinking is true', async () => {
      const mockResponse = createChatResponse();

      expect(modelHandler.output({ showThinking: true }, mockResponse)).toBe(
        'Thinking: Think think\n\nThe answer is 42.',
      );
    });

    it('should strip a multi-line <reasoning> block and leading whitespace when showThinking is false', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              content: '<reasoning>line one\nline two</reasoning>\n\nFinal answer',
            },
          },
        ],
      };

      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe('Final answer');
    });

    it('should leave content untouched when no reasoning block is present (any showThinking value)', async () => {
      const mockResponse = {
        choices: [{ message: { content: 'Just the answer.' } }],
      };

      expect(modelHandler.output({}, mockResponse)).toBe('Just the answer.');
      expect(modelHandler.output({ showThinking: true }, mockResponse)).toBe('Just the answer.');
      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe('Just the answer.');
    });

    it('should handle a reasoning-only response across all showThinking values', async () => {
      const mockResponse = {
        choices: [{ message: { content: '<reasoning>just thinking</reasoning>' } }],
      };

      // Default: verbatim.
      expect(modelHandler.output({}, mockResponse)).toBe('<reasoning>just thinking</reasoning>');
      // showThinking:false would strip to '', so it falls back to the full content instead of
      // silently dropping the whole response.
      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe(
        '<reasoning>just thinking</reasoning>',
      );
      // showThinking:true still surfaces the reasoning even when the answer is empty.
      expect(modelHandler.output({ showThinking: true }, mockResponse)).toBe(
        'Thinking: just thinking\n\n',
      );
    });

    it('should return content verbatim for an unterminated <reasoning> tag (no data loss)', async () => {
      const mockResponse = {
        choices: [{ message: { content: '<reasoning>oops no closing tag, the answer is 42' } }],
      };

      expect(modelHandler.output({}, mockResponse)).toBe(
        '<reasoning>oops no closing tag, the answer is 42',
      );
      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe(
        '<reasoning>oops no closing tag, the answer is 42',
      );
    });

    it('should only strip the leading <reasoning> block when showThinking is false, leaving later ones as answer content', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              content:
                '<reasoning>first</reasoning>answer with <reasoning>literal</reasoning> data',
            },
          },
        ],
      };

      // Non-greedy match strips only the first block; subsequent ones are part of the answer.
      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe(
        'answer with <reasoning>literal</reasoning> data',
      );
    });

    it('should not strip a mid-content <reasoning> block when showThinking is false (regex is start-anchored)', async () => {
      const mockResponse = {
        choices: [{ message: { content: 'The answer <reasoning>is</reasoning> here.' } }],
      };

      expect(modelHandler.output({ showThinking: false }, mockResponse)).toBe(
        'The answer <reasoning>is</reasoning> here.',
      );
    });

    it('should throw an error for API errors', async () => {
      const mockErrorResponse = { error: 'API Error occurred' };
      expect(() => modelHandler.output({}, mockErrorResponse)).toThrow(
        'OpenAI API error: API Error occurred',
      );
    });

    it('should return undefined for unrecognized formats', async () => {
      const mockResponse = { something: 'else' };
      const result = modelHandler.output({}, mockResponse);
      expect(result).toBeUndefined();
    });
  });

  describe('tokenUsage', () => {
    it('should extract token usage from OpenAI response format', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: 25,
          completion_tokens: 75,
          total_tokens: 100,
        },
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 25,
        completion: 75,
        total: 100,
        numRequests: 1,
      });
    });

    it('should handle string token counts', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: '30',
          completion_tokens: '60',
          total_tokens: '90',
        },
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 30,
        completion: 60,
        total: 90,
        numRequests: 1,
      });
    });

    it('should surface reasoning and cached token details for parity with the OpenAI provider', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: 19,
          completion_tokens: 22,
          total_tokens: 41,
          completion_tokens_details: { reasoning_tokens: 12 },
          prompt_tokens_details: { cached_tokens: 8 },
        },
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 19,
        completion: 22,
        total: 41,
        numRequests: 1,
        completionDetails: { reasoning: 12, cacheReadInputTokens: 8 },
      });
    });

    it('should surface reasoning alone when no cached-token detail is present', async () => {
      const result = modelHandler.tokenUsage!(
        {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 20,
            total_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 7 },
          },
        },
        'Test prompt',
      );
      // No prompt_tokens_details => cacheReadInputTokens must be absent (not 0).
      expect(result).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        numRequests: 1,
        completionDetails: { reasoning: 7 },
      });
    });

    it('should surface cached input tokens alone when no reasoning detail is present', async () => {
      const result = modelHandler.tokenUsage!(
        {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 20,
            total_tokens: 30,
            prompt_tokens_details: { cached_tokens: 5 },
          },
        },
        'Test prompt',
      );
      // No completion_tokens_details => reasoning must be absent.
      expect(result).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        numRequests: 1,
        completionDetails: { cacheReadInputTokens: 5 },
      });
    });

    it('should include reasoning:0 but drop cached_tokens:0 (asymmetric guards: !== undefined vs > 0)', async () => {
      const result = modelHandler.tokenUsage!(
        {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 20,
            total_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 0 },
            prompt_tokens_details: { cached_tokens: 0 },
          },
        },
        'Test prompt',
      );
      // reasoning:0 is reported (guard is `!== undefined`); cached:0 is dropped (guard is `> 0`).
      expect(result).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        numRequests: 1,
        completionDetails: { reasoning: 0 },
      });
    });

    it('should omit completionDetails entirely when only cached_tokens:0 is present', async () => {
      const result = modelHandler.tokenUsage!(
        {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 20,
            total_tokens: 30,
            prompt_tokens_details: { cached_tokens: 0 },
          },
        },
        'Test prompt',
      );
      // cached:0 dropped and no reasoning => no completionDetails key at all.
      expect(result).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        numRequests: 1,
      });
    });

    it('should return undefined token counts when usage is not provided', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              content: 'Response without usage info',
            },
          },
        ],
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: undefined,
        completion: undefined,
        total: undefined,
        numRequests: 1,
      });
    });
  });
});

describe('BEDROCK_MODEL MISTRAL_LARGE_2407', () => {
  const modelHandler = BEDROCK_MODEL.MISTRAL_LARGE_2407;

  describe('params', () => {
    it('should use the chat-completion request format without top_k', async () => {
      const config = {
        max_tokens: 200,
        temperature: 0.7,
        top_p: 0.9,
        top_k: 50, // This should be ignored
      };
      const prompt = 'What is the capital of France?';
      const stop = ['END'];

      const params = await modelHandler.params(config, prompt, stop);

      expect(params).toEqual({
        messages: [{ role: 'user', content: prompt }],
        stop,
        max_tokens: 200,
        temperature: 0.7,
        top_p: 0.9,
        // top_k should not be included
      });
      expect(params).not.toHaveProperty('top_k');
    });

    it('should use default values when config is not provided', async () => {
      const config = {};
      const prompt = 'Hello, how are you?';
      const stop: string[] = [];

      const params = await modelHandler.params(config, prompt, stop);

      expect(params).toEqual({
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 1024,
        temperature: 0,
        top_p: 1,
      });
      expect(params).not.toHaveProperty('top_k');
    });
  });

  describe('output', () => {
    it('should extract output from chat completion format', async () => {
      const mockResponse = {
        id: 'b8f7363d-4aed-42cf-879a-7a8db4f37be3',
        object: 'chat.completion',
        created: 1743034280,
        model: 'mistral-large-2407',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: 'This is a test response in chat completion format.',
            },
            finish_reason: 'stop',
          },
        ],
      };

      expect(modelHandler.output({}, mockResponse)).toBe(
        'This is a test response in chat completion format.',
      );
    });

    it('should return undefined for unrecognized formats', async () => {
      const mockResponse = { something: 'else' };

      const result = modelHandler.output({}, mockResponse);
      expect(result).toBeUndefined();
    });
  });

  describe('tokenUsage', () => {
    it(
      'should extract token usage from chat completion format',
      createMistralUsageCheck(modelHandler),
    );

    it('should return undefined token counts when not provided by the API', async () => {
      const mockResponse = createChatResponse('This is a test response');

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toHaveProperty('prompt', undefined);
      expect(result).toHaveProperty('completion', undefined);
      expect(result).toHaveProperty('total', undefined);
      expect(result).toHaveProperty('numRequests', 1);
    });
  });
});

describe('BEDROCK_MODEL MISTRAL_CHAT', () => {
  const modelHandler = BEDROCK_MODEL.MISTRAL_CHAT;

  it('should preserve structured chat prompts for newer Mistral models', async () => {
    const prompt = JSON.stringify([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Summarize this.' },
    ]);

    const params = await modelHandler.params({}, prompt, []);

    expect(params).toEqual({
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Summarize this.' },
      ],
      max_tokens: 1024,
      temperature: 0,
      top_p: 1,
    });
  });
});

describe('BEDROCK_MODEL DEEPSEEK', () => {
  const modelHandler = BEDROCK_MODEL.DEEPSEEK;

  describe('params', () => {
    it('should wrap prompt with thinking tags', async () => {
      const config = {
        max_tokens: 1000,
        temperature: 0.8,
        top_p: 0.95,
      };
      const prompt = 'Solve this complex problem';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        prompt: '\nSolve this complex problem\n<think>\n',
        max_tokens: 1000,
        temperature: 0.8,
        top_p: 0.95,
      });
    });

    it('should use default values when config is not provided', async () => {
      const config = {};
      const prompt = 'Test prompt';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        prompt: '\nTest prompt\n<think>\n',
        temperature: 0,
        top_p: 1.0,
      });
    });

    it('should respect environment variables', async () => {
      mockProcessEnv({ AWS_BEDROCK_MAX_TOKENS: '2000' });
      mockProcessEnv({ AWS_BEDROCK_TEMPERATURE: '0.5' });
      mockProcessEnv({ AWS_BEDROCK_TOP_P: '0.9' });

      const config = {};
      const prompt = 'Test with env vars';

      const params = await modelHandler.params(config, prompt);

      expect(params).toEqual({
        prompt: '\nTest with env vars\n<think>\n',
        max_tokens: 2000,
        temperature: 0.5,
        top_p: 0.9,
      });

      mockProcessEnv({ AWS_BEDROCK_MAX_TOKENS: undefined });
      mockProcessEnv({ AWS_BEDROCK_TEMPERATURE: undefined });
      mockProcessEnv({ AWS_BEDROCK_TOP_P: undefined });
    });
  });

  describe('output', () => {
    it('should extract text from DeepSeek response with thinking', async () => {
      const mockResponse = createThinkTaggedCompletionResponse();
      const config = { showThinking: true };

      const result = modelHandler.output(config, mockResponse);

      expect(result).toBe('<think>Let me think about this problem...</think>\nThe answer is 42.');
    });

    it('should hide thinking when showThinking is false', async () => {
      const mockResponse = createThinkTaggedCompletionResponse();
      const config = { showThinking: false };

      const result = modelHandler.output(config, mockResponse);

      expect(result).toBe('The answer is 42.');
    });

    it('should return full response when no thinking tags present', async () => {
      const mockResponse = {
        choices: [
          {
            text: 'Direct response without thinking',
          },
        ],
      };
      const config = { showThinking: false };

      const result = modelHandler.output(config, mockResponse);

      expect(result).toBe('Direct response without thinking');
    });

    it('should handle error in response', async () => {
      const mockResponse = {
        error: 'API error occurred',
      };

      expect(() => modelHandler.output({}, mockResponse)).toThrow(
        'DeepSeek API error: API error occurred',
      );
    });

    it('should return undefined for unrecognized response format', async () => {
      const mockResponse = { something: 'else' };
      const result = modelHandler.output({}, mockResponse);
      expect(result).toBeUndefined();
    });
  });

  describe('tokenUsage', () => {
    it('should extract token usage from DeepSeek response', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: 30,
          completion_tokens: 70,
          total_tokens: 100,
        },
      };

      const usage = modelHandler.tokenUsage(mockResponse, 'test');

      expect(usage).toEqual({
        prompt: 30,
        completion: 70,
        total: 100,
        numRequests: 1,
      });
    });

    it('should handle string token values', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: '30',
          completion_tokens: '70',
          total_tokens: '100',
        },
      };

      const usage = modelHandler.tokenUsage(mockResponse, 'test');

      expect(usage).toEqual({
        prompt: 30,
        completion: 70,
        total: 100,
        numRequests: 1,
      });
    });

    it('should return undefined values when token counts are not provided', async () => {
      const mockResponse = {};

      const usage = modelHandler.tokenUsage(mockResponse, 'test');

      expect(usage).toEqual({
        prompt: undefined,
        completion: undefined,
        total: undefined,
        numRequests: 1,
      });
    });
  });
});

describe('BEDROCK_MODEL DEEPSEEK_CHAT', () => {
  const modelHandler = BEDROCK_MODEL.DEEPSEEK_CHAT;

  describe('params', () => {
    it('should use the chat-completion request format for V3 models', async () => {
      const params = await modelHandler.params(
        {
          max_tokens: 1000,
          temperature: 0.8,
          top_p: 0.95,
        },
        'Solve this problem',
        ['END'],
      );

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'Solve this problem' }],
        max_tokens: 1000,
        temperature: 0.8,
        top_p: 0.95,
        stop: ['END'],
      });
    });
  });

  describe('output', () => {
    it('should extract output from chat completion format', async () => {
      expect(
        modelHandler.output(
          {},
          {
            choices: [
              {
                message: {
                  content: 'This is a V3 response.',
                },
              },
            ],
          },
        ),
      ).toBe('This is a V3 response.');
    });
  });

  describe('tokenUsage', () => {
    it('should extract token usage from usage objects', async () => {
      expect(
        modelHandler.tokenUsage!(
          {
            usage: {
              prompt_tokens: 12,
              completion_tokens: 18,
              total_tokens: 30,
            },
          },
          'prompt',
        ),
      ).toEqual({
        prompt: 12,
        completion: 18,
        total: 30,
        numRequests: 1,
      });
    });
  });
});

describe('BEDROCK_MODEL token counting functionality', () => {
  describe('MISTRAL model handler', () => {
    const modelHandler = BEDROCK_MODEL.MISTRAL;

    it('should extract token usage from API response when available', async () => {
      const mockResponse = createCompletionUsage();

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 25,
        completion: 50,
        total: 75,
        numRequests: 1,
      });
    });

    it('should handle string token counts', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: '25',
          completion_tokens: '50',
          total_tokens: '75',
        },
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 25,
        completion: 50,
        total: 75,
        numRequests: 1,
      });
    });

    it('should prefer API-reported total_tokens when it differs from prompt + completion', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: 25,
          completion_tokens: 50,
          total_tokens: 99,
        },
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 25,
        completion: 50,
        total: 99,
        numRequests: 1,
      });
    });

    it('should return undefined token counts when not provided by the API', async () => {
      const mockResponse = {
        outputs: [{ text: 'This is a generated response' }],
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toHaveProperty('prompt', undefined);
      expect(result).toHaveProperty('completion', undefined);
      expect(result).toHaveProperty('total', undefined);
      expect(result).toHaveProperty('numRequests', 1);
    });
  });

  describe('MISTRAL_LARGE_2407 model handler', () => {
    const modelHandler = BEDROCK_MODEL.MISTRAL_LARGE_2407;

    it(
      'should extract token usage from chat completion format',
      createMistralUsageCheck(modelHandler),
    );

    it('should handle string token counts', async () => {
      const mockResponse = {
        prompt_tokens: '30',
        completion_tokens: '45',
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 30,
        completion: 45,
        total: 75, // 30 + 45 = 75, not "3045"
        numRequests: 1,
      });
    });

    it('should prefer API-reported total_tokens when chat completion totals differ', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: 30,
          completion_tokens: 45,
          total_tokens: 101,
        },
      };

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 30,
        completion: 45,
        total: 101,
        numRequests: 1,
      });
    });

    it('should return undefined token counts when not provided by the API', async () => {
      const mockResponse = createChatResponse('This is a test response');

      const result = modelHandler.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toHaveProperty('prompt', undefined);
      expect(result).toHaveProperty('completion', undefined);
      expect(result).toHaveProperty('total', undefined);
      expect(result).toHaveProperty('numRequests', 1);
    });
  });

  describe('Llama model handler', () => {
    it('should extract token usage from Llama response', async () => {
      const mockResponse = {
        generation: 'Test response',
        prompt_token_count: 10,
        generation_token_count: 20,
      };

      const handler = getLlamaModelHandler(LlamaVersion.V3);
      const result = handler.tokenUsage!(mockResponse, 'Test prompt');

      expect(result).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        numRequests: 1,
      });
    });

    it('should handle string token counts', async () => {
      const mockResponse = {
        generation: 'Test response',
        prompt_token_count: '10',
        generation_token_count: '20',
      };

      const handler = getLlamaModelHandler(LlamaVersion.V3);
      const result = handler.tokenUsage!(mockResponse, 'Test prompt');

      expect(result).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        numRequests: 1,
      });
    });
  });

  describe('Claude model handlers', () => {
    it('should handle new-style token fields in Claude Messages', async () => {
      const mockResponse = {
        usage: {
          input_tokens: 15,
          output_tokens: 25,
        },
      };

      const result = BEDROCK_MODEL.CLAUDE_MESSAGES.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 15,
        completion: 25,
        total: 40,
        numRequests: 1,
      });
    });

    it('counts cached prompt tokens and reports the cache breakdown', async () => {
      // The hand-rolled reader counted only input_tokens, so a cached prompt reported 100
      // instead of 1200 — while calculateBedrockInvokeModelCost billed from the very same
      // cache fields, leaving cost and usage disagreeing about one response.
      const result = BEDROCK_MODEL.CLAUDE_MESSAGES.tokenUsage!(
        {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 200,
            output_tokens: 50,
          },
        },
        'Test prompt',
      );
      expect(result).toEqual({
        prompt: 1200,
        completion: 50,
        total: 1250,
        numRequests: 1,
        completionDetails: { cacheReadInputTokens: 900, cacheCreationInputTokens: 200 },
      });
    });

    it('reports Claude thinking tokens as reasoning', async () => {
      const result = BEDROCK_MODEL.CLAUDE_MESSAGES.tokenUsage!(
        {
          usage: {
            input_tokens: 10,
            output_tokens: 50,
            output_tokens_details: { thinking_tokens: 30 },
          },
        },
        'Test prompt',
      );
      expect(result.completionDetails).toEqual({ reasoning: 30 });
    });

    it('still accepts the alternate prompt_tokens/completion_tokens names', async () => {
      const result = BEDROCK_MODEL.CLAUDE_MESSAGES.tokenUsage!(
        { usage: { prompt_tokens: 15, completion_tokens: 25 } },
        'Test prompt',
      );
      expect(result).toEqual({ prompt: 15, completion: 25, total: 40, numRequests: 1 });
    });

    it('treats a zero input_tokens count as zero rather than missing', async () => {
      const result = BEDROCK_MODEL.CLAUDE_MESSAGES.tokenUsage!(
        { usage: { input_tokens: 0, output_tokens: 7 } },
        'Test prompt',
      );
      expect(result.prompt).toBe(0);
      expect(result.total).toBe(7);
    });

    it('should handle string token counts in Claude Messages', async () => {
      const mockResponse = {
        usage: {
          input_tokens: '15',
          output_tokens: '25',
        },
      };

      const result = BEDROCK_MODEL.CLAUDE_MESSAGES.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 15,
        completion: 25,
        total: 40,
        numRequests: 1,
      });
    });

    it('should handle old-style token fields in Claude Completion', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: 20,
          completion_tokens: 30,
          total_tokens: 50,
        },
      };

      const result = BEDROCK_MODEL.CLAUDE_COMPLETION.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 20,
        completion: 30,
        total: 50,
        numRequests: 1,
      });
    });

    it('should handle string token counts in Claude Completion', async () => {
      const mockResponse = {
        usage: {
          prompt_tokens: '20',
          completion_tokens: '30',
          total_tokens: '50',
        },
      };

      const result = BEDROCK_MODEL.CLAUDE_COMPLETION.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 20,
        completion: 30,
        total: 50,
        numRequests: 1,
      });
    });
  });

  describe('AMAZON_NOVA model handler', () => {
    it('should handle numeric token counts', async () => {
      const mockResponse = {
        usage: {
          inputTokens: 100,
          outputTokens: 200,
          totalTokens: 300,
        },
      };

      const result = BEDROCK_MODEL.AMAZON_NOVA.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 100,
        completion: 200,
        total: 300,
        numRequests: 1,
      });
    });

    it('should handle string token counts', async () => {
      const mockResponse = {
        usage: {
          inputTokens: '113',
          outputTokens: '335',
          totalTokens: '448',
        },
      };

      const result = BEDROCK_MODEL.AMAZON_NOVA.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 113,
        completion: 335,
        total: 448, // 113 + 335 = 448, not "113335"
        numRequests: 1,
      });
    });
  });

  describe('COHERE model handlers', () => {
    it('should handle numeric token counts in COHERE_COMMAND', async () => {
      const mockResponse = {
        meta: {
          billed_units: {
            input_tokens: 50,
            output_tokens: 100,
          },
        },
      };

      const result = BEDROCK_MODEL.COHERE_COMMAND.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 50,
        completion: 100,
        total: 150,
        numRequests: 1,
      });
    });

    it('should handle string token counts in COHERE_COMMAND', async () => {
      const mockResponse = {
        meta: {
          billed_units: {
            input_tokens: '50',
            output_tokens: '100',
          },
        },
      };

      const result = BEDROCK_MODEL.COHERE_COMMAND.tokenUsage!(mockResponse, 'Test prompt');
      expect(result).toEqual({
        prompt: 50,
        completion: 100,
        total: 150, // 50 + 100 = 150, not "50100"
        numRequests: 1,
      });
    });
  });
});

it.each([
  'AMAZON_NOVA',
  'AMAZON_NOVA_2',
  'COHERE_COMMAND',
  'COHERE_COMMAND_R',
  'CLAUDE_COMPLETION',
  'CLAUDE_MESSAGES',
  'DEEPSEEK',
  'OPENAI',
  'MISTRAL_CHAT',
  'LLAMA2',
] as const)('keeps missing usage fresh and explicit for %s', (model) => {
  const handler = BEDROCK_MODEL[model].tokenUsage!;
  const result = handler({}, 'prompt');
  expect(Reflect.ownKeys(result)).toEqual(['prompt', 'completion', 'total', 'numRequests']);
  expect(result).toEqual({
    prompt: undefined,
    completion: undefined,
    total: undefined,
    numRequests: 1,
  });
  expect(handler({}, 'prompt')).not.toBe(result);
});

it('keeps independently replaceable Bedrock token callbacks', () => {
  expect(BEDROCK_MODEL.AMAZON_NOVA.tokenUsage).not.toBe(BEDROCK_MODEL.AMAZON_NOVA_2.tokenUsage);
  expect(BEDROCK_MODEL.COHERE_COMMAND.tokenUsage).not.toBe(
    BEDROCK_MODEL.COHERE_COMMAND_R.tokenUsage,
  );
});

describe('AWS_BEDROCK_MODELS mapping', () => {
  it.each(['fable-5-1', 'mythos-5-1', 'fable-5-2', 'mythos-5-2'])(
    'maps %s US and global profiles and rejects the bare ID',
    (model) => {
      for (const prefix of ['us.', 'global.']) {
        const id = `${prefix}anthropic.claude-${model}`;
        expect(AWS_BEDROCK_MODELS[id]).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
        expect(getHandlerForModel(id)).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
      }
      expect(() => getHandlerForModel(`anthropic.claude-${model}`)).toThrow(
        'requires a cross-region inference profile',
      );
      expect(AWS_BEDROCK_MODELS[`eu.anthropic.claude-${model}`]).toBeUndefined();
    },
  );

  it('maps Fable to Runtime and keeps Messages-only Mythos out of the registry', () => {
    expect(AWS_BEDROCK_MODELS['anthropic.claude-fable-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-fable-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-fable-5']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['global.anthropic.claude-fable-5']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['anthropic.claude-mythos-5']).toBeUndefined();
    // Grok 4.6 is served natively only through its inference profiles; the bare id has no
    // on-demand throughput and is handled by the mantle Responses path instead.
    expect(getHandlerForModel('us.xai.grok-4.6')).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    expect(getHandlerForModel('global.xai.grok-4.6')).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    expect(() => getHandlerForModel('xai.grok-4.6')).toThrow(/inference profile/);
    expect(() => getHandlerForModel('us.xai.grok-4.3')).toThrow(/inference profile/);

    expect(getHandlerForModel('anthropic.claude-fable-5')).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(() => getHandlerForModel('anthropic.claude-mythos-5')).toThrow(/Anthropic Messages API/);
    expect(() => getHandlerForModel('us.anthropic.claude-mythos-5')).toThrow(
      /Anthropic Messages API/,
    );
  });

  it('maps Claude Opus 5 across its Runtime inference profiles', () => {
    expect(AWS_BEDROCK_MODELS['anthropic.claude-opus-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-opus-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-opus-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['au.anthropic.claude-opus-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['global.anthropic.claude-opus-5']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['jp.anthropic.claude-opus-5']).toBeUndefined();
    expect(getHandlerForModel('anthropic.claude-opus-5')).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(getHandlerForModel('us.anthropic.claude-opus-5')).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
  });

  it('maps Claude Opus 5.5 across the base and regional inference profiles', () => {
    // Verified via `aws bedrock list-inference-profiles` (2026-09-23): Opus 5.5 exposes
    // base + us./eu./jp./au./global.
    for (const id of [
      'anthropic.claude-opus-5-5',
      'us.anthropic.claude-opus-5-5',
      'eu.anthropic.claude-opus-5-5',
      'jp.anthropic.claude-opus-5-5',
      'au.anthropic.claude-opus-5-5',
      'global.anthropic.claude-opus-5-5',
    ]) {
      expect(AWS_BEDROCK_MODELS[id]).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
      expect(getHandlerForModel(id)).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    }
  });

  it('maps Claude Sonnet 5.5 across the base and global inference profiles', () => {
    for (const id of ['anthropic.claude-sonnet-5-5', 'global.anthropic.claude-sonnet-5-5']) {
      expect(AWS_BEDROCK_MODELS[id]).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
      expect(getHandlerForModel(id)).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    }
    expect(getHandlerForModel('us.anthropic.claude-sonnet-5-5')).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
  });

  it('maps Claude Sonnet 5 across the base and regional inference profiles', () => {
    // Sonnet 5 exposes base + us./eu./au./global.
    expect(AWS_BEDROCK_MODELS['anthropic.claude-sonnet-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-sonnet-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-sonnet-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['au.anthropic.claude-sonnet-5']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['global.anthropic.claude-sonnet-5']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(getHandlerForModel('us.anthropic.claude-sonnet-5')).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
  });

  it('should have the correct model mappings', async () => {
    expect(AWS_BEDROCK_MODELS['anthropic.claude-3-5-sonnet-20241022-v2:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-5-sonnet-20241022-v2:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['anthropic.claude-3-7-sonnet-20250219-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-7-sonnet-20250219-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-3-7-sonnet-20250219-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['meta.llama3-1-405b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_1);
    expect(AWS_BEDROCK_MODELS['meta.llama3-3-70b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_3);
    expect(AWS_BEDROCK_MODELS['mistral.mistral-large-2407-v1:0']).toBe(
      BEDROCK_MODEL.MISTRAL_LARGE_2407,
    );
    expect(AWS_BEDROCK_MODELS['meta.llama4-scout-17b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA4);
    expect(AWS_BEDROCK_MODELS['meta.llama4-maverick-17b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA4);
    expect(AWS_BEDROCK_MODELS['us.meta.llama4-scout-17b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA4);
    expect(AWS_BEDROCK_MODELS['us.meta.llama4-maverick-17b-instruct-v1:0']).toBe(
      BEDROCK_MODEL.LLAMA4,
    );
  });

  it('should support newer model IDs via region prefixes', async () => {
    [
      'us.meta.llama3-2-3b-instruct-v1:0',
      'eu.meta.llama3-2-3b-instruct-v1:0',
      'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
      'us.meta.llama4-scout-17b-instruct-v1:0',
      'eu.meta.llama4-maverick-17b-instruct-v1:0',
    ].forEach((modelId) => {
      // Check if the model starts with a region prefix
      const baseModelId = modelId.split('.').slice(1).join('.');

      // Check if there's a match for the base model
      const handler =
        AWS_BEDROCK_MODELS[baseModelId] ||
        (baseModelId.startsWith('meta.llama3-2') ? BEDROCK_MODEL.LLAMA3_2 : null) ||
        (baseModelId.startsWith('meta.llama4') ? BEDROCK_MODEL.LLAMA4 : null) ||
        (baseModelId.startsWith('anthropic.claude') ? BEDROCK_MODEL.CLAUDE_MESSAGES : null);

      expect(handler).toBeTruthy();
    });
  });

  it('should map DeepSeek models correctly', async () => {
    expect(AWS_BEDROCK_MODELS['deepseek.r1-v1:0']).toBe(BEDROCK_MODEL.DEEPSEEK);
    expect(AWS_BEDROCK_MODELS['deepseek.v3-v1:0']).toBe(BEDROCK_MODEL.DEEPSEEK_CHAT);
    expect(AWS_BEDROCK_MODELS['deepseek.v3.2']).toBe(BEDROCK_MODEL.DEEPSEEK_CHAT);
    expect(AWS_BEDROCK_MODELS['us.deepseek.r1-v1:0']).toBe(BEDROCK_MODEL.DEEPSEEK);
  });

  it('should map newer Mistral models correctly', async () => {
    [
      'mistral.devstral-2-123b',
      'mistral.magistral-small-2509',
      'mistral.ministral-3-14b-instruct',
      'mistral.ministral-3-8b-instruct',
      'mistral.ministral-3-3b-instruct',
      'mistral.mistral-large-3-675b-instruct',
      'mistral.pixtral-large-2502-v1:0',
      'mistral.voxtral-mini-3b-2507',
      'mistral.voxtral-small-24b-2507',
      'us.mistral.pixtral-large-2502-v1:0',
      'eu.mistral.pixtral-large-2502-v1:0',
    ].forEach((modelId) => {
      expect(AWS_BEDROCK_MODELS[modelId]).toBe(BEDROCK_MODEL.MISTRAL_CHAT);
    });
  });

  it('should map OpenAI models correctly', async () => {
    expect(AWS_BEDROCK_MODELS['openai.gpt-oss-120b-1:0']).toBe(BEDROCK_MODEL.OPENAI);
    expect(AWS_BEDROCK_MODELS['openai.gpt-oss-20b-1:0']).toBe(BEDROCK_MODEL.OPENAI);
    expect(AWS_BEDROCK_MODELS['openai.gpt-oss-safeguard-120b']).toBe(BEDROCK_MODEL.OPENAI);
    expect(AWS_BEDROCK_MODELS['openai.gpt-oss-safeguard-20b']).toBe(BEDROCK_MODEL.OPENAI);
  });

  it('should not register frontier gpt-5.x models for the InvokeModel path', async () => {
    // Frontier models are served via the OpenAI-compatible Responses API, not InvokeModel,
    // so they must not appear in the InvokeModel model map.
    expect(AWS_BEDROCK_MODELS['openai.gpt-5.5']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['openai.gpt-5.4']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['openai.gpt-5.6-sol']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['openai.gpt-5.6-terra']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['openai.gpt-5.6-luna']).toBeUndefined();
  });

  describe('getHandlerForModel OpenAI routing', () => {
    it('should resolve versioned gpt-oss runtime ids to the InvokeModel OpenAI handler', () => {
      expect(getHandlerForModel('openai.gpt-oss-120b-1:0')).toBe(BEDROCK_MODEL.OPENAI);
      expect(getHandlerForModel('openai.gpt-oss-20b-1:0')).toBe(BEDROCK_MODEL.OPENAI);
      // Registered bare safeguard ids resolve via the exact-match lookup.
      expect(getHandlerForModel('openai.gpt-oss-safeguard-120b')).toBe(BEDROCK_MODEL.OPENAI);
    });

    it('should reject the bare Mantle gpt-oss id instead of sending it to InvokeModel', () => {
      // `openai.gpt-oss-120b` (no version suffix) is the Bedrock Mantle id; the bedrock:
      // provider uses the InvokeModel runtime API, so it must reject it with the runtime id.
      expect(() => getHandlerForModel('openai.gpt-oss-120b')).toThrow(/Mantle id/);
      expect(() => getHandlerForModel('openai.gpt-oss-120b')).toThrow(/openai\.gpt-oss-120b-1:0/);
      expect(() => getHandlerForModel('openai.gpt-oss-20b')).toThrow(/Mantle id/);
    });

    it('should throw a clear error for frontier gpt-5.x ids on the InvokeModel path', () => {
      // Frontier models are routed to the Responses provider before reaching this handler;
      // a direct/forced InvokeModel resolution should explain that rather than silently try.
      expect(() => getHandlerForModel('openai.gpt-5.5')).toThrow(/Responses API/);
      expect(() => getHandlerForModel('openai.gpt-5.4')).toThrow(/Responses API/);
      expect(() => getHandlerForModel('openai.gpt-5.6-sol')).toThrow(/Responses API/);
      expect(() => getHandlerForModel('openai.gpt-5.6-terra')).toThrow(/Responses API/);
      expect(() => getHandlerForModel('openai.gpt-5.6-luna')).toThrow(/Responses API/);
    });

    it('should suggest the bare frontier id when a region/geo-prefixed frontier id is forced down InvokeModel', () => {
      // AWS offers no Geo/Global inference profiles for the frontier models; the error should
      // point at the supported bare id rather than echo the invalid prefixed one.
      expect(() => getHandlerForModel('us.openai.gpt-5.5')).toThrow(/bedrock:openai\.gpt-5\.5/);
      expect(() => getHandlerForModel('global.openai.gpt-5.4')).toThrow(/bedrock:openai\.gpt-5\.4/);
    });

    it('should still throw for genuinely unknown models', () => {
      expect(() => getHandlerForModel('totally.unknown-model')).toThrow(
        'Unknown Amazon Bedrock model',
      );
    });
  });

  it('lists the Canada Nova Lite inference profile and omits unlisted Nova profiles', () => {
    expect(AWS_BEDROCK_MODELS['ca.amazon.nova-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    for (const id of [
      'apac.amazon.nova-micro-v1:0',
      'apac.amazon.nova-2-lite-v1:0',
      'apac.amazon.nova-premier-v1:0',
      'eu.amazon.nova-premier-v1:0',
    ]) {
      expect(AWS_BEDROCK_MODELS[id]).toBeUndefined();
    }
  });

  it('should map APAC regional models correctly', async () => {
    expect(AWS_BEDROCK_MODELS['apac.amazon.nova-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['apac.amazon.nova-pro-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['apac.anthropic.claude-3-5-sonnet-20240620-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['apac.anthropic.claude-3-haiku-20240307-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['apac.anthropic.claude-opus-4-1-20250805-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['apac.meta.llama4-scout-17b-instruct-v1:0']).toBe(
      BEDROCK_MODEL.LLAMA4,
    );
    expect(AWS_BEDROCK_MODELS['apac.meta.llama4-maverick-17b-instruct-v1:0']).toBe(
      BEDROCK_MODEL.LLAMA4,
    );
  });

  it('should map EU regional models correctly', async () => {
    expect(AWS_BEDROCK_MODELS['eu.amazon.nova-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['eu.amazon.nova-micro-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['eu.amazon.nova-pro-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-3-5-sonnet-20240620-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-3-7-sonnet-20250219-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-3-haiku-20240307-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-opus-4-1-20250805-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['eu.meta.llama3-2-1b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_2);
    expect(AWS_BEDROCK_MODELS['eu.meta.llama3-2-3b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_2);
    expect(AWS_BEDROCK_MODELS['eu.meta.llama4-scout-17b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA4);
    expect(AWS_BEDROCK_MODELS['eu.meta.llama4-maverick-17b-instruct-v1:0']).toBe(
      BEDROCK_MODEL.LLAMA4,
    );
  });

  it('should map US regional models correctly', async () => {
    expect(AWS_BEDROCK_MODELS['us.amazon.nova-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['us.amazon.nova-micro-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['us.amazon.nova-pro-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    expect(AWS_BEDROCK_MODELS['us.amazon.nova-premier-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA);
    // Withdrawn from Bedrock in every commercial region; deregistered so it raises
    // "Unknown Amazon Bedrock model" instead of silently hitting the Claude catch-all.
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-5-haiku-20241022-v1:0']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-5-sonnet-20240620-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-5-sonnet-20241022-v2:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-7-sonnet-20250219-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-3-haiku-20240307-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-opus-4-1-20250805-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us.deepseek.r1-v1:0']).toBe(BEDROCK_MODEL.DEEPSEEK);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-1-405b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_1);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-1-70b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_1);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-1-8b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_1);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-2-11b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_2);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-2-1b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_2);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-2-3b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_2);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-2-90b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_2);
    expect(AWS_BEDROCK_MODELS['us.meta.llama3-3-70b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA3_3);
    expect(AWS_BEDROCK_MODELS['us.meta.llama4-scout-17b-instruct-v1:0']).toBe(BEDROCK_MODEL.LLAMA4);
    expect(AWS_BEDROCK_MODELS['us.meta.llama4-maverick-17b-instruct-v1:0']).toBe(
      BEDROCK_MODEL.LLAMA4,
    );
  });

  it('should map US Gov Cloud models correctly', async () => {
    expect(AWS_BEDROCK_MODELS['us-gov.anthropic.claude-3-5-sonnet-20240620-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['us-gov.anthropic.claude-3-haiku-20240307-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
  });

  it('does not list models that are EOL on Bedrock (removed from all regions)', () => {
    // Verified via `aws bedrock list-foundation-models` across all commercial regions: these
    // are no longer offered anywhere, so they must not appear in the supported-models list.
    // (Claude 3.5/3.7 Sonnet are intentionally kept — still offered in APAC regions.)
    for (const id of RETIRED_BEDROCK_MODEL_IDS) {
      expect(AWS_BEDROCK_MODELS[id]).toBeUndefined();
    }
  });

  it.each(RETIRED_BEDROCK_MODEL_IDS)('rejects retired direct model id %s', (modelName) => {
    expect(() => getHandlerForModel(modelName)).toThrow(
      `Unknown Amazon Bedrock model: ${modelName}`,
    );
  });

  it.each([
    'arn:aws:bedrock:us-east-2:123456789012:inference-profile/eu.anthropic.claude-3-5-haiku-20241022-v1:0',
    'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-opus-20240229-v1:0',
    'arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-3-5-haiku-20241022-v1:0',
  ])('rejects a retired model named by its ARN (%s)', (modelName) => {
    expect(() => getHandlerForModel(modelName, { inferenceModelType: 'claude' })).toThrow(
      `Unknown Amazon Bedrock model: ${modelName}`,
    );
  });

  it('allows application inference profiles without inferring their underlying model', () => {
    const modelArn =
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123xyz789';
    expect(getHandlerForModel(modelArn, { inferenceModelType: 'claude' })).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
  });

  it.each(RETIRED_BEDROCK_MODEL_IDS)(
    'rejects retired model id %s under every inference profile prefix',
    (modelName) => {
      for (const prefix of [
        'us.',
        'us-gov.',
        'eu.',
        'apac.',
        'global.',
        'jp.',
        'au.',
        'ca.',
        'in.',
      ]) {
        expect(() => getHandlerForModel(`${prefix}${modelName}`)).toThrow(
          `Unknown Amazon Bedrock model: ${prefix}${modelName}`,
        );
      }
    },
  );

  it('keeps Claude 3.5/3.7 Sonnet (still offered in APAC regions)', () => {
    expect(AWS_BEDROCK_MODELS['anthropic.claude-3-5-sonnet-20240620-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['anthropic.claude-3-5-sonnet-20241022-v2:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
    expect(AWS_BEDROCK_MODELS['anthropic.claude-3-7-sonnet-20250219-v1:0']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );
  });

  it('should map Claude Opus 4.7 models correctly', async () => {
    // Base model ID (no -v1 suffix for 4.7+).
    expect(AWS_BEDROCK_MODELS['anthropic.claude-opus-4-7']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);

    // Cross-region inference profiles (verified via the AWS model card).
    // Opus 4.7 uses `jp.`/`au.`/`global.` instead of the older `apac.` prefix.
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-opus-4-7']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-opus-4-7']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['jp.anthropic.claude-opus-4-7']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['au.anthropic.claude-opus-4-7']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['global.anthropic.claude-opus-4-7']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );

    // Sanity check: the -v1 suffix variant (which Anthropic/AWS docs do not publish) is NOT
    // registered. Regressing this would silently route requests through the generic fallback.
    expect(AWS_BEDROCK_MODELS['anthropic.claude-opus-4-7-v1']).toBeUndefined();
  });

  it('should map Claude Opus 4.8 models correctly', async () => {
    // Base model ID (no -v1 suffix, mirroring Opus 4.7).
    expect(AWS_BEDROCK_MODELS['anthropic.claude-opus-4-8']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);

    // Cross-region inference profiles mirror the Opus 4.7 set
    // (`us.`/`eu.`/`jp.`/`au.`/`global.`, with no older `apac.` prefix).
    expect(AWS_BEDROCK_MODELS['us.anthropic.claude-opus-4-8']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['eu.anthropic.claude-opus-4-8']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['jp.anthropic.claude-opus-4-8']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['au.anthropic.claude-opus-4-8']).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(AWS_BEDROCK_MODELS['global.anthropic.claude-opus-4-8']).toBe(
      BEDROCK_MODEL.CLAUDE_MESSAGES,
    );

    // Sanity check: the -v1 suffix variant is NOT registered.
    expect(AWS_BEDROCK_MODELS['anthropic.claude-opus-4-8-v1']).toBeUndefined();
  });

  it('should map Nova 2 models correctly', async () => {
    // Base model ID
    expect(AWS_BEDROCK_MODELS['amazon.nova-2-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA_2);

    // Regional model IDs
    expect(AWS_BEDROCK_MODELS['us.amazon.nova-2-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA_2);
    expect(AWS_BEDROCK_MODELS['eu.amazon.nova-2-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA_2);
    expect(AWS_BEDROCK_MODELS['jp.amazon.nova-2-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA_2);

    // Global cross-region inference
    expect(AWS_BEDROCK_MODELS['global.amazon.nova-2-lite-v1:0']).toBe(BEDROCK_MODEL.AMAZON_NOVA_2);

    // Nova 2 Sonic supports only InvokeModelWithBidirectionalStream. It must not appear in the
    // ordinary InvokeModel mapping, and AWS publishes no geo inference profile for it.
    expect(AWS_BEDROCK_MODELS['amazon.nova-2-sonic-v1:0']).toBeUndefined();
    expect(AWS_BEDROCK_MODELS['us.amazon.nova-2-sonic-v1:0']).toBeUndefined();
  });
});

describe('Bedrock InvokeModel', () => {
  it('uses the ambient chain and adaptive retries at the regional endpoint for incomplete credentials', async () => {
    const client = provider({ region: 'us-west-2', accessKeyId: 'incomplete' });
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(send.mock.calls[0][0]).toMatchObject({
      hostname: 'bedrock-runtime.us-west-2.amazonaws.com',
      path: '/model/us.anthropic.claude-3-7-sonnet-20250219-v1%3A0/invoke',
      headers: {
        authorization: expect.stringContaining('Credential=ambient-key/'),
        'amz-sdk-request': expect.stringContaining('max=10'),
      },
    });
    const retryStrategy = await (await client.getBedrockInstance()).config.retryStrategy();
    expect(retryStrategy).toMatchObject({ mode: 'adaptive' });
  });

  it('applies the attempt limit and signs with the configured session at a custom endpoint', async () => {
    mockProcessEnv({ AWS_BEDROCK_MAX_RETRIES: '4', HTTPS_PROXY: 'http://proxy.example' });
    const client = provider({ ...credentials, endpoint: 'https://gateway.example' });
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(send.mock.calls[0][0]).toMatchObject({
      hostname: 'gateway.example',
      headers: {
        authorization: expect.stringContaining('Credential=account-key/'),
        'x-amz-security-token': 'session',
        'amz-sdk-request': expect.stringContaining('max=4'),
      },
    });
  });

  it('signs with credentials resolved from the configured SSO profile', async () => {
    await provider({ profile: 'team' }).callApi('Hi');
    expect(fromSSO).toHaveBeenCalledWith({ profile: 'team' });
    expect(send.mock.calls[0][0].headers.authorization).toContain('Credential=team-key/');
  });

  it('prefers explicit credentials when resolving a credential identity', async () => {
    expect(
      await provider({ ...credentials, apiKey: 'bearer', profile: 'team' }).getCredentials(),
    ).toEqual(credentials);
  });

  it.each([
    ['configured-token', 'ambient-token', 'configured-token'],
    ['configured-token', undefined, 'configured-token'],
  ])(
    'sends bearer authentication with config=%s and environment=%s',
    async (apiKey, ambient, expected) => {
      mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: ambient });
      const client = provider({ apiKey, profile: 'team' });
      expect(await client.getCredentials()).toBeUndefined();
      await client.callApi('Hi');
      const { headers } = send.mock.calls[0][0];
      expect(headers.Authorization ?? headers.authorization).toBe(`Bearer ${expected}`);
    },
  );

  it('sends the environment bearer when SigV4 credentials are unavailable', async () => {
    mockProcessEnv({
      AWS_ACCESS_KEY_ID: undefined,
      AWS_SECRET_ACCESS_KEY: undefined,
      AWS_BEARER_TOKEN_BEDROCK: 'ambient-token',
    });
    expect((await provider({ profile: 'team' }).callApi('Hi')).output).toBe('Hello');
    expect(fromSSO).not.toHaveBeenCalled();
    const { headers } = send.mock.calls[0][0];
    expect(headers.Authorization ?? headers.authorization).toBe('Bearer ambient-token');
  });

  it('reports a truncated JSON response as a provider error', async () => {
    const payload = reply({});
    payload.response.body = Buffer.from('{"content":');
    send.mockResolvedValueOnce(payload);
    const result = await provider().callApi('Hi');
    expect(result.error).toContain('API response error');
  });

  it('requires a family for an opaque profile and applies the prompt family to that ARN', async () => {
    mockProcessEnv({ AWS_BEDROCK_STOP: '["END"]' });
    const client = provider({}, opaqueArn);
    await expect(client.callApi('Hi')).rejects.toThrow(
      'Inference profile requires inferenceModelType',
    );
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(reply(chatResponse('Profile answer')));
    const result = await client.callApi(
      'Hi',
      context({ inferenceModelType: 'openai', max_completion_tokens: 13 }),
    );
    expect(result.output).toBe('Profile answer');
    expect(decodeURIComponent(send.mock.calls[0][0].path)).toBe(`/model/${opaqueArn}/invoke`);
    expect(body()).toMatchObject({
      max_completion_tokens: 13,
      stop: ['END'],
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });

  it('sends nested sources and data URLs to Llama 3.2 90B', async () => {
    const content = [
      { type: 'image', source: { bytes: 'data:image/jpeg;base64,YQ==' } },
      { type: 'image', image: { source: { data: 'Yg==' } } },
      { type: 'image', source: { data: 'data:image/jpeg;base64,Yw==' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,ZA==' } },
    ];
    send.mockResolvedValueOnce(reply({ generation: 'Four images' }));
    const client = provider({}, 'us.meta.llama3-2-90b-instruct-v1:0');
    expect((await client.callApi(JSON.stringify([{ role: 'user', content }]))).output).toBe(
      'Four images',
    );
    expect(body().images).toEqual(['YQ==', 'Yg==', 'Yw==', 'ZA==']);
    expect(body().prompt).toContain('<|image|><|image|><|image|><|image|>');
  });

  it('merges prompt overrides and renders tool variables for a single invocation', async () => {
    const config = { region: 'us-east-1', temperature: 0.7, max_tokens: 25 };
    const client = provider(config);
    await client.callApi(
      'Request',
      context({
        temperature: 0,
        tools: [
          {
            name: 'weather',
            description: 'Weather for {{city}}',
            input_schema: { type: 'object' },
          },
        ],
      }),
    );
    expect(body()).toMatchObject({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Request' }] }],
      tools: [{ name: 'weather', description: 'Weather for Lima' }],
      max_tokens: 25,
      temperature: 0,
    });
    send.mockClear();
    await client.callApi('Next', context({ max_tokens: 41 }));
    expect(body()).toMatchObject({ max_tokens: 41, temperature: 0.7 });
    expect(body().tools).toBeUndefined();
    expect(body().tool_choice).toBeUndefined();
  });

  it('renders live and cached reasoning with the current prompt override', async () => {
    useCache();
    send.mockResolvedValueOnce(reply(chatResponse('<reasoning>Plan</reasoning>Answer')));
    const client = provider({ showThinking: false }, gptOss);
    const visible = context({ showThinking: true });
    expect((await client.callApi('Hi', visible)).output).toBe('Thinking: Plan\n\nAnswer');
    expect(await client.callApi('Hi')).toMatchObject({ cached: true, output: 'Answer' });
    expect(await client.callApi('Hi', visible)).toMatchObject({
      cached: true,
      output: 'Thinking: Plan\n\nAnswer',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reads a stored raw model response before sending an API request', async () => {
    const memory = useCache();
    vi.spyOn(memory, 'get').mockResolvedValueOnce('{"content":[{"type":"text","text":"saved"}]}');
    expect(await provider().callApi('Hi')).toMatchObject({ cached: true, output: 'saved' });
    expect(send).not.toHaveBeenCalled();
  });

  it('isolates cached replies by model, region, endpoint, prompt and credentials', async () => {
    const write = vi.spyOn(useCache(), 'set');
    const prompt = 'private-prompt';
    const signed = {
      apiKey: 'private-token',
      accessKeyId: 'private-id',
      secretAccessKey: 'private-secret',
    };
    async function miss(config: BedrockOptions, model = claude, text = prompt) {
      const output = 'reply ' + send.mock.calls.length;
      send.mockResolvedValueOnce(reply({ content: [{ type: 'text', text: output }] }));
      expect((await provider(config, model).callApi(text)).output).toBe(output);
      expect(write.mock.lastCall![0]).not.toContain('private-');
      expect(await provider(config, model).callApi(text)).toMatchObject({ output, cached: true });
    }

    await miss({});
    expect(await provider({ accessKeyId: 'alone' }).callApi(prompt)).toMatchObject({
      output: 'reply 0',
      cached: true,
    });
    await miss({}, 'anthropic.claude-3-7-sonnet-20250219-v1:0');
    await miss({}, claude, 'another');
    await miss({ region: 'us-west-2' });
    await miss({ endpoint: 'https://private-endpoint.example' });
    for (const value of ['private-first', 'private-next']) {
      await miss({ profile: value });
      await miss({ apiKey: value });
      await miss({ ...signed, sessionToken: value });
      const input_schema = {
        type: 'object',
        properties: { apiKey: { type: 'string', description: value } },
      };
      const tools = [{ name: 'lookup', description: 'Lookup', input_schema }];
      const toolConfig = { ...signed, tools };
      await miss(toolConfig);
      expect(body().tools).toEqual(tools);
    }
    await miss(signed);
    await miss({ ...signed, accessKeyId: 'private-other' });
    await miss({ ...signed, secretAccessKey: 'private-rotated' });
    for (const value of ['private-ambient', 'private-renewed']) {
      mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: value });
      await miss({});
    }
  });

  it('replays a signed reply after reloading the provider', async () => {
    const memory = useCache();
    expect((await provider(credentials).callApi('Hi')).output).toBe('Hello');
    vi.resetModules();
    const { AwsBedrockCompletionProvider } = await import('../../../src/providers/bedrock/index');
    useCache(memory, await import('../../../src/cache'));
    const reloaded = new AwsBedrockCompletionProvider(claude, { config: credentials });
    expect(await reloaded.callApi('Hi')).toMatchObject({ output: 'Hello', cached: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  const claudeResponse = (usage: unknown) => ({ content: [{ type: 'text', text: 'ok' }], usage });

  const grok = 'us.xai.grok-4.7';
  const kimi = 'us.moonshotai.kimi-k3';
  it.each([
    ['priority', 'flex', 0.003102],
    ['flex', 'priority', 0.010857],
    ['priority', undefined, 0.010857],
  ] as const)(
    'sends Grok tier %s and prices tier %s in GovCloud',
    async (requested, served, expected) => {
      const result = await invoke(
        grok,
        { ...cachedChat, service_tier: served },
        {
          region: 'us-gov-west-1',
          service_tier: requested,
        },
      );
      expect(body()).toMatchObject({
        service_tier: requested,
        messages: [{ role: 'user', content: 'Hi' }],
      });
      expect(result.output).toBe('ok');
      expect(result.cost).toBeCloseTo(expected, 12);
    },
  );
  it.each([
    [grok, 'us-gov-east-1', 'Grok 4.7 InvokeModel'],
    [kimi, 'ap-south-1', 'Kimi K3'],
  ])('rejects a reserved tier on %s before dispatch', async (model, region, reason) => {
    const settings = { region, service_tier: 'reserved' };
    const client = provider(settings, model);
    await expect(client.callApi('Hi')).rejects.toThrow(
      reason + ' supports default, priority, and flex',
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['default', 'priority', 'flex'])(
    'transmits Kimi tier %s without estimating an unknown price',
    async (service_tier) => {
      const result = await invoke(kimi, chatResponse('ok'), { service_tier });
      expect(body().service_tier).toEqual(service_tier);
      expect(result.output).toBe('ok');
      expect(result.cost).toBeUndefined();
    },
  );
  it.each([grok, 'global.zai.glm-5.3', kimi])(
    'retains cache and reasoning usage with an unpriced write on %s',
    async (model) => {
      const usage = {
        prompt_tokens: 1000,
        completion_tokens: 250,
        total_tokens: 1250,
        prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 },
        completion_tokens_details: { reasoning_tokens: 150 },
      };
      const result = await invoke(model, openaiResponse(usage));
      expect(result.output).toBe('ok');
      expect(result.tokenUsage).toEqual({
        prompt: 1000,
        completion: 250,
        total: 1250,
        numRequests: 1,
        completionDetails: {
          reasoning: 150,
          cacheReadInputTokens: 800,
          cacheCreationInputTokens: 100,
        },
      });
      expect(result.cost).toBeUndefined();
    },
  );

  const openaiResponse = (usage: unknown) => ({ ...chatResponse('ok'), usage });
  const cachedChat = openaiResponse({
    prompt_tokens: 1000,
    completion_tokens: 500,
    total_tokens: 1500,
    prompt_tokens_details: { cached_tokens: 200 },
  });
  const mixedTtl = claudeResponse({
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 500,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 },
  });
  const cachedClaude = (input_tokens: number) =>
    claudeResponse({
      input_tokens,
      output_tokens: 500,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 100,
    });

  const ordinary = claudeResponse({ input_tokens: 100, output_tokens: 200 });
  const profileArn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/';

  it.each([
    ['us.xai.grok-4.6', expect.closeTo(0.00517, 12)],
    ['xai.grok-4.6', undefined],
    ['us.xai.grok-4.6-future', undefined],
    ['global.xai.grok-4.5', undefined],
  ])('prices only a published Grok profile wrapped in an ARN (%s)', async (model, cost) => {
    const result = await invoke(profileArn + model, cachedChat, { inferenceModelType: 'openai' });
    expect(result.output).toBe('ok');
    expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 500 });
    expect(result.cost).toEqual(cost);
  });

  it.each([
    ['us.xai.grok-4.7', cachedChat, 1000, 0.00517],
    ['global.xai.grok-4.7', cachedChat, 1000, 0.0047],
    ['global.anthropic.claude-fable-5-2', cachedClaude(1000), 1300, 0.02904],
    ['global.anthropic.claude-mythos-5-2', cachedClaude(0), 300, 0.02104],
    ['us.xai.grok-4.6', cachedChat, 1000, 0.00517],
    ['global.xai.grok-4.6', cachedChat, 1000, 0.0047],
    [
      'anthropic.claude-fable-5',
      claudeResponse({ input_tokens: 100, output_tokens: 50 }),
      100,
      0.00385,
    ],
    ['global.anthropic.claude-fable-5', mixedTtl, 700, 0.00555],
    ['global.anthropic.claude-sonnet-5', mixedTtl, 700, 0.00111],
    ['global.anthropic.claude-opus-5', ordinary, 100, 0.0055],
    ['us.anthropic.claude-opus-5', ordinary, 100, 0.00605],
    ['global.anthropic.claude-sonnet-5', ordinary, 100, 0.0022],
    ['us.anthropic.claude-sonnet-5', ordinary, 100, 0.00242],
    ['jp.anthropic.claude-opus-5-5', cachedClaude(1000), 1300, 0.015994],
    ['anthropic.claude-sonnet-5-5', cachedClaude(1000), 1300, 0.007997],
    ['us.anthropic.claude-fable-5-1', cachedClaude(1000), 1300, 0.03993],
    ['us.anthropic.claude-mythos-5-1', cachedClaude(1000), 1300, 0.03993],
    ['global.anthropic.claude-fable-5-1', cachedClaude(1000), 1300, 0.0363],
    ['global.anthropic.claude-opus-5-5', cachedClaude(1000), 1300, 0.01454],
    ['global.anthropic.claude-sonnet-5-5', cachedClaude(1000), 1300, 0.00727],
    ['global.anthropic.claude-mythos-5-1', cachedClaude(1000), 1300, 0.0363],
    ['global.anthropic.claude-mythos-5-1', cachedClaude(0), 300, 0.0263],
    ['global.anthropic.claude-fable-5', cachedClaude(0), 300, 0.02645],
    ['zai.glm-5', openaiResponse({ prompt_tokens: 100, completion_tokens: 200 }), 100, 0.00074],
    [
      'zai.glm-5',
      openaiResponse({ prompt_tokens: 10000, completion_tokens: 5000, total_tokens: 15000 }),
      10000,
      0.026,
    ],
    [
      gptOss,
      openaiResponse({ prompt_tokens: 1000000, completion_tokens: 1000000, total_tokens: 2000000 }),
      1000000,
      0.75,
    ],
  ] as const)('prices $0 with $2 reported prompt tokens', async (model, payload, prompt, cost) => {
    const result = await invoke(model, payload);
    expect(result.output).toBe('ok');
    expect(result.tokenUsage?.prompt).toBe(prompt);
    expect(result.cost).toBeCloseTo(cost, 12);
  });

  it.each([
    ['mistral.mistral-large-3-675b-instruct', cachedChat],
    ['qwen.qwen3-coder-480b-a35b-v1:0', cachedChat],
    [
      'cohere.command-r-plus-v1:0',
      { text: 'ok', meta: { billed_units: { input_tokens: 1000000, output_tokens: 1000000 } } },
    ],
    ['anthropic.claude-sonnet-4-6', claudeResponse({ input_tokens: 200001, output_tokens: 1000 })],
    [
      'anthropic.claude-opus-4-8',
      claudeResponse({
        input_tokens: 10000,
        output_tokens: 5000,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 2000,
      }),
    ],
  ] as const)('leaves unverified InvokeModel pricing unset for %s', async (model, payload) => {
    const result = await invoke(model, payload);
    expect(result.output).toBe('ok');
    expect(result.tokenUsage?.prompt).toBeGreaterThan(0);
    expect(result.tokenUsage?.completion).toBeGreaterThan(0);
    expect(result.cost).toBeUndefined();
  });
});

describe('Claude InvokeModel parameters', () => {
  const opus46 = 'us.anthropic.claude-opus-4-6-v1';
  const opus48 = 'us.anthropic.claude-opus-4-8';
  const opus5 = 'global.anthropic.claude-opus-5';
  const sonnet55 = 'global.anthropic.claude-sonnet-5-5';
  const fable = 'anthropic.claude-fable-5';
  const haiku = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
  const manual = { type: 'enabled', budget_tokens: 8000 } as const;
  const disabled = { type: 'disabled' } as const;
  const adaptive = { type: 'adaptive' } as const;
  const betweenTools = { type: 'between_tools' } as const;

  it('extracts system text and preserves native image and text blocks', async () => {
    const message = {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
      ],
    };
    const prompt = JSON.stringify([{ role: 'system', content: 'Be concise' }, message]);
    expect(await request(claude, {}, prompt)).toMatchObject({
      system: 'Be concise',
      messages: [message],
    });
  });

  const lines = [
    { type: 'text', text: 'One' },
    { type: 'text', text: 'Two' },
  ];
  it.each([
    ['One', [{ type: 'text', text: 'One' }]],
    [lines, lines],
  ] as const)('sends a lone system message %j as a user turn', async (content, expected) => {
    const result = await request(claude, {}, JSON.stringify([{ role: 'system', content }]));
    expect(result.messages).toEqual([{ role: 'user', content: expected }]);
    expect(result.system).toBeUndefined();
  });

  const tools = [
    {
      name: 'weather',
      description: 'Get weather',
      input_schema: {
        type: 'object' as const,
        properties: { city: { type: 'string' as const } },
        required: ['city'],
      },
    },
  ];
  const auto = { type: 'auto' } as const;
  const required = { type: 'any' } as const;
  const weather = { type: 'tool', name: 'weather' } as const;
  it.each([
    [claude, weather, weather],
    [claude, auto, auto],
    [sonnet55, auto, auto],
    [sonnet55, required, undefined],
    [sonnet55, weather, undefined],
    [fable, required, undefined],
    [fable, weather, undefined],
  ] as const)(
    'retains tools when processing %s choice %j',
    async (model, tool_choice, expected) => {
      const result = await request(model, { tools, tool_choice });
      expect(result.tools).toEqual(tools);
      expect(result.tool_choice).toEqual(expected);
    },
  );

  it.each([
    'us.anthropic.claude-opus-4-7',
    opus48,
    'us.anthropic.claude-opus-5',
    'us.anthropic.claude-haiku-5',
    'global.anthropic.claude-research-preview-6',
  ])('silently drops unsupported temperature on %s', async (model) => {
    const warn = vi.spyOn(logger, 'warn');
    expect((await request(model, { temperature: 0.5 })).temperature).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    'claude-prod-5',
    'claude-prod-25',
    'claude-team-blue-12',
    'claude-prod-20260811',
    'claude-haiku-5-5',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ])('keeps native sampling and manual thinking for opaque profile %s', async (name) => {
    const model = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/' + name;
    const config = { inferenceModelType: 'claude', temperature: 0.5 };
    const thinking = { type: 'enabled', budget_tokens: 8192 };
    const manual = await request(model, { ...config, thinking });
    expect(manual).toMatchObject({ thinking, max_tokens: 9216 });
    expect(manual).not.toHaveProperty('temperature');
    const disabled = { type: 'disabled' };
    const choice = { type: 'any' };
    const explicit = await request(model, {
      ...config,
      thinking: disabled,
      tool_choice: choice,
      effort: 'max',
    });
    expect(explicit).toMatchObject({
      thinking: disabled,
      tool_choice: choice,
      output_config: { effort: 'max' },
      temperature: 0.5,
      max_tokens: 1024,
    });
  });

  it.each(
    ['arn:aws:bedrock:us-east-1', 'arn:aws-us-gov:bedrock:us-gov-west-1'].flatMap((prefix) =>
      ['haiku-prod', 'claude-haiku-5-5', 'claude-opus-5-5'].map(
        (name) => prefix + ':123456789012:application-inference-profile/' + name,
      ),
    ),
  )('honors only explicit temperature for %s', async (model) => {
    for (const temperature of [undefined, 0, 0.5]) {
      const payload = { content: [{ type: 'text', text: 'READY' }] };
      const result = await invoke(model, payload, { inferenceModelType: 'claude', temperature });
      expect(result.output).toBe('READY');
      expect(body().max_tokens).toBe(1024);
      expect(body().temperature).toBe(temperature);
    }
  });

  it('omits default temperature during extended thinking', async () => {
    expect((await request(haiku)).temperature).toBe(0);
    const result = await request(haiku, { max_tokens: 8192, thinking: manual });
    expect(result.thinking).toEqual(manual);
    expect(result.temperature).toBeUndefined();
  });

  it('keeps explicit zero and raises the cap when it equals the manual budget on Opus 4.6', async () => {
    expect((await request(opus46, { temperature: 0 })).temperature).toBe(0);
    expect(await request(opus46, { max_tokens: 8000, thinking: manual })).toMatchObject({
      max_tokens: 9024,
      thinking: manual,
    });
  });

  it('honors an explicit cap on an Opus model with default thinking', async () => {
    expect((await request(opus5, { max_tokens: 77 })).max_tokens).toBe(77);
  });

  it.each([
    [opus48, undefined, undefined, 1024],
    [opus5, undefined, undefined, 2048],
    [opus5, disabled, disabled, 1024],
    ['us.anthropic.claude-sonnet-5', disabled, disabled, 1024],
    [sonnet55, undefined, undefined, 2048],
    [sonnet55, disabled, betweenTools, 1024],
    [sonnet55, betweenTools, betweenTools, 1024],
    ['global.anthropic.claude-opus-5-5', disabled, undefined, 2048],
    ['global.anthropic.claude-fable-5-2', disabled, undefined, 2048],
    ['global.anthropic.claude-fable-5-1', disabled, undefined, 2048],
  ] as const)('sets the cap for %s with thinking %j', async (model, thinking, normalized, cap) => {
    const result = await request(model, { thinking });
    expect(result.thinking).toEqual(normalized);
    expect(result.max_tokens).toBe(cap);
    expect(result.temperature).toBeUndefined();
  });

  it.each([
    [opus48, manual, adaptive],
    [opus48, adaptive, adaptive],
    [opus48, disabled, disabled],
    [fable, { ...manual, display: 'summarized' }, { ...adaptive, display: 'summarized' }],
    [fable, disabled, undefined],
  ] as const)('normalizes thinking for %s from %j', async (model, thinking, expected) => {
    const result = await request(model, { temperature: 0.5, thinking });
    expect(result.thinking).toEqual(expected);
    expect(result.temperature).toBeUndefined();
  });
});

it.each([
  [
    opaqueArn,
    { inferenceModelType: 'titan' },
    'results',
    { outputText: 'First' },
    { outputText: 'Second' },
  ],
  ['cohere.command-custom', {}, 'generations', { text: 'First' }, { text: 'Second' }],
] as const)('reads the first %s result when present', async (model, config, field, first, next) => {
  for (const [items, expected] of [
    [[first, next], 'First'],
    [[], undefined],
    [undefined, undefined],
  ] as const) {
    expect((await invoke(model, { [field]: items }, config)).output).toBe(expected);
  }
});

describe('native Llama prompts', () => {
  const defaults = { temperature: 0, top_p: 1, max_gen_len: 1024 };
  const sampling = { temperature: 0.5, top_p: 0.9, max_gen_len: 71 };
  const conversation = JSON.stringify([
    { role: 'system', content: ' Rules ' },
    { role: 'user', content: [{ type: 'text', text: 'Tell' }, { text: 'a' }, 'joke'] },
    { role: 'assistant', content: 'Knock knock' },
    { role: 'user', content: 'Who?' },
  ]);
  const llama3 = `<|begin_of_text|><|start_header_id|>system<|end_header_id|>

Rules<|eot_id|><|start_header_id|>user<|end_header_id|>

Tell a joke<|eot_id|><|start_header_id|>assistant<|end_header_id|>

Knock knock<|eot_id|><|start_header_id|>user<|end_header_id|>

Who?<|eot_id|><|start_header_id|>assistant<|end_header_id|>`;
  const llama4 = `<|begin_of_text|><|header_start|>system<|header_end|>

Rules<|eot|><|header_start|>user<|header_end|>

Tell a joke<|eot|><|header_start|>assistant<|header_end|>

Knock knock<|eot|><|header_start|>user<|header_end|>

Who?<|eot|><|header_start|>assistant<|header_end|>`;
  const llama2System = '<s>[INST] <<SYS>>\nRules\n<</SYS>>\n\n';

  it.each([
    [
      'llama2',
      llama2System + 'Tell a joke [/INST] Knock knock </s><s>[INST] Who? [/INST]',
      '<s>[INST] Hi [/INST]',
    ],
    ['llama3', llama3, plain3],
    ['llama4', llama4, plain4],
  ] as const)(
    'formats roles and plain prompts with %s delimiters',
    async (inferenceModelType, prompt, plain) => {
      expect(await request(opaqueArn, { inferenceModelType }, conversation)).toEqual({
        ...defaults,
        prompt,
      });
      expect(await request(opaqueArn, { ...sampling, inferenceModelType })).toEqual({
        ...sampling,
        prompt: plain,
      });
    },
  );

  it.each(['llama3.1', 'llama3.2', 'llama3.3'] as const)(
    'uses Llama 3 headers for %s',
    async (inferenceModelType) => {
      expect(await request(opaqueArn, { ...sampling, inferenceModelType })).toEqual({
        ...sampling,
        prompt: plain3,
      });
    },
  );

  it('keeps a lone Llama 2 system instruction open and closes an assistant turn', async () => {
    const config = { inferenceModelType: 'llama2' };
    const system = { role: 'system', content: 'Rules' };
    expect((await request(opaqueArn, config, JSON.stringify([system]))).prompt).toBe(llama2System);
    const exchange = [
      system,
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
    ];
    expect((await request(opaqueArn, config, JSON.stringify(exchange))).prompt).toBe(
      llama2System + 'Hi [/INST] Hello </s>',
    );
  });

  const vision = 'us.meta.llama3-2-11b-instruct-v1:0';
  const small = 'us.meta.llama3-2-3b-instruct-v1:0';
  const photo = { type: 'image', source: { bytes: 'YQ==' } };
  const imageUrl = { type: 'image_url', image_url: { url: 'data:image/png;base64,Yw==' } };
  const user = (...content: unknown[]) => ({ role: 'user', content });
  const params = (model: string, ...messages: unknown[]) =>
    request(model, {}, JSON.stringify(messages));

  it('keeps image positions and base64 order within and across 11B turns', async () => {
    const first = user(
      photo,
      { type: 'text', text: ' or ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Yg==' } },
    );
    const next = user({ type: 'text', text: 'How' }, { type: 'text', text: ' about ' }, imageUrl);
    expect(await params(vision, first, { role: 'assistant', content: 'First' }, next)).toEqual({
      ...defaults,
      prompt: `<|begin_of_text|><|start_header_id|>user<|end_header_id|>

<|image|> or <|image|><|eot_id|><|start_header_id|>assistant<|end_header_id|>

First<|eot_id|><|start_header_id|>user<|end_header_id|>

How about <|image|><|eot_id|><|start_header_id|>assistant<|end_header_id|>`,
      images: ['YQ==', 'Yg==', 'Yw=='],
    });
  });

  it('omits the images array on text-only vision prompts', async () => {
    expect(await params(vision, { role: 'user', content: 'Hi' })).toEqual({
      ...defaults,
      prompt: plain3,
    });
  });

  it.each([
    [small, photo],
    ['us.meta.llama3-2-1b-instruct-v1:0', photo],
    [small, { image: { source: { data: 'YQ==' } } }],
    [small, imageUrl],
  ] as const)(
    'rejects %s input with %j and suggests its Converse selector',
    async (model, block) => {
      const result = params(model, user({ type: 'text', text: 'Describe' }, block));
      await expect(result).rejects.toThrow('Multimodal content (images) detected');
      await expect(result).rejects.toThrow(`bedrock:converse:${model}`);
    },
  );
});

describe('BEDROCK_MODEL.QWEN', () => {
  const qwenHandler = BEDROCK_MODEL.QWEN;

  describe('params', () => {
    it('should format prompt and parameters correctly', async () => {
      const config = {
        max_tokens: 2048,
        temperature: 0.7,
        top_p: 0.9,
        showThinking: true,
      };
      const prompt = 'Write a Python function';
      const stop = ['</code>'];

      const result = await qwenHandler.params(
        config,
        prompt,
        stop,
        'qwen.qwen3-coder-480b-a35b-v1:0',
      );

      expect(result.messages).toEqual([{ role: 'user', content: 'Write a Python function' }]);
      expect(result.max_tokens).toBe(2048);
      expect(result.temperature).toBe(0.7);
      expect(result.top_p).toBe(0.9);
      expect(result.stop).toEqual(['</code>']);
    });

    it('should handle tool configuration', async () => {
      const config = {
        max_tokens: 1024,
        tools: [
          {
            type: 'function' as const,
            function: {
              name: 'calculate',
              description: 'Perform calculations',
              parameters: {
                type: 'object',
                properties: {
                  expression: { type: 'string' },
                },
                required: ['expression'],
              },
            },
          },
        ],
        tool_choice: 'auto' as const,
      };
      const prompt = 'Calculate 5 + 3';

      const result = await qwenHandler.params(config, prompt);

      expect(result.tools).toEqual(config.tools);
      expect(result.tool_choice).toBe('auto');
    });

    it('should use environment variables for defaults', async () => {
      mockProcessEnv({ AWS_BEDROCK_TEMPERATURE: '0.5' });
      mockProcessEnv({ AWS_BEDROCK_TOP_P: '0.8' });

      const config = {};
      const prompt = 'Test prompt';

      const result = await qwenHandler.params(config, prompt);

      expect(result.temperature).toBe(0.5);
      expect(result.top_p).toBe(0.8);

      mockProcessEnv({ AWS_BEDROCK_TEMPERATURE: undefined });
      mockProcessEnv({ AWS_BEDROCK_TOP_P: undefined });
    });
  });

  describe('output', () => {
    it('should handle normal text response', async () => {
      const config = {};
      const responseJson = {
        choices: [
          {
            message: {
              content:
                'Here is a Python function:\n\ndef factorial(n):\n    if n <= 1:\n        return 1\n    return n * factorial(n - 1)',
            },
          },
        ],
      };

      const result = qwenHandler.output(config, responseJson);

      expect(result).toBe(
        'Here is a Python function:\n\ndef factorial(n):\n    if n <= 1:\n        return 1\n    return n * factorial(n - 1)',
      );
    });

    it('should handle tool call response', async () => {
      const config = {};
      const responseJson = {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  type: 'function',
                  function: {
                    name: 'calculate',
                    arguments: '{"expression": "15 * 8 + 42"}',
                  },
                },
              ],
            },
          },
        ],
      };

      const result = qwenHandler.output(config, responseJson);

      expect(result).toContain('Called function calculate');
      expect(result).toContain('15 * 8 + 42');
    });

    it('should handle thinking mode response', async () => {
      const config = { showThinking: true };
      const responseJson = createChatResponse(
        '<think>Let me think about this step by step...</think>The answer is 42',
      );

      const result = qwenHandler.output(config, responseJson);

      expect(result).toBe('<think>Let me think about this step by step...</think>The answer is 42');
    });

    it('should hide thinking when showThinking is false', async () => {
      const config = { showThinking: false };
      const responseJson = createChatResponse(
        '<think>Let me think about this step by step...</think>The answer is 42',
      );

      const result = qwenHandler.output(config, responseJson);

      expect(result).toBe('The answer is 42');
      expect(result).not.toContain('think>');
    });

    it('should handle error response', async () => {
      const config = {};
      const responseJson = {
        error: {
          message: 'Model not found',
          code: 'ModelNotFoundException',
        },
      };

      expect(() => qwenHandler.output(config, responseJson)).toThrow(
        'Qwen API error: [object Object]',
      );
    });
  });

  describe('tokenUsage', () => {
    it('should extract token usage from response', async () => {
      const responseJson = {
        usage: {
          prompt_tokens: 50,
          completion_tokens: 100,
          total_tokens: 150,
        },
      };

      const result = qwenHandler.tokenUsage(responseJson, '');

      expect(result).toEqual({
        total: 150,
        prompt: 50,
        completion: 100,
        numRequests: 1,
      });
    });

    it('should handle missing usage data', async () => {
      const responseJson = {};

      const result = qwenHandler.tokenUsage(responseJson, '');

      expect(result).toEqual({
        total: undefined,
        prompt: undefined,
        completion: undefined,
        numRequests: 1,
      });
    });
  });
});

describe('Qwen model mapping', () => {
  it('should include all Qwen models in AWS_BEDROCK_MODELS', async () => {
    const qwenModels = [
      'qwen.qwen3-coder-next',
      'qwen.qwen3-coder-480b-a35b-v1:0',
      'qwen.qwen3-coder-30b-a3b-v1:0',
      'qwen.qwen3-next-80b-a3b',
      'qwen.qwen3-vl-235b-a22b',
      'qwen.qwen3-235b-a22b-2507-v1:0',
      'qwen.qwen3-32b-v1:0',
    ];

    qwenModels.forEach((modelId) => {
      expect(AWS_BEDROCK_MODELS[modelId]).toBeDefined();
      expect(AWS_BEDROCK_MODELS[modelId]).toBe(BEDROCK_MODEL.QWEN);
    });
  });

  it('should recognize qwen models by prefix', async () => {
    const provider = new AwsBedrockCompletionProvider('qwen.qwen3-coder-480b-a35b-v1:0');
    expect(provider.modelName).toBe('qwen.qwen3-coder-480b-a35b-v1:0');
  });
});

describe('coerceStrToNum', () => {
  it('should convert string numbers to numeric values', async () => {
    expect(coerceStrToNum('42')).toBe(42);
    expect(coerceStrToNum('3.14')).toBe(3.14);
    expect(coerceStrToNum('-10')).toBe(-10);
    expect(coerceStrToNum('0')).toBe(0);
  });

  it('should return original value for numbers', async () => {
    expect(coerceStrToNum(42)).toBe(42);
    expect(coerceStrToNum(3.14)).toBe(3.14);
    expect(coerceStrToNum(-10)).toBe(-10);
    expect(coerceStrToNum(0)).toBe(0);
  });

  it('should handle undefined values', async () => {
    expect(coerceStrToNum(undefined)).toBeUndefined();
  });

  it('should convert invalid string numbers to NaN', async () => {
    expect(Number.isNaN(coerceStrToNum('not-a-number') as number)).toBe(true);
  });
});

describe('BEDROCK_MODEL OPENAI_COMPAT', () => {
  const modelHandler = BEDROCK_MODEL.OPENAI_COMPAT;

  describe('params', () => {
    it('sends max_tokens (not max_completion_tokens) with the OpenAI chat schema', async () => {
      const params = await modelHandler.params(
        { max_tokens: 256, temperature: 0.4, top_p: 0.9 },
        'Hello there',
        ['STOP'],
      );

      expect(params).toEqual({
        messages: [{ role: 'user', content: 'Hello there' }],
        max_tokens: 256,
        temperature: 0.4,
        top_p: 0.9,
        stop: ['STOP'],
      });
      expect(params).not.toHaveProperty('max_completion_tokens');
    });

    it('omits temperature and top_p when not configured', async () => {
      const params = await modelHandler.params({}, 'Hi', []);
      expect(params).toEqual({ messages: [{ role: 'user', content: 'Hi' }] });
      expect(params).not.toHaveProperty('temperature');
      expect(params).not.toHaveProperty('top_p');
    });

    it('passes through reasoning_effort and OpenAI-format tools', async () => {
      const tools = [
        {
          type: 'function' as const,
          function: { name: 'calc', description: 'do math', parameters: { type: 'object' } },
        },
      ];
      const params = await modelHandler.params(
        { reasoning_effort: 'high', tools, tool_choice: 'auto' },
        'compute',
        [],
      );
      expect(params.reasoning_effort).toBe('high');
      expect(params.tools).toEqual(tools);
      expect(params.tool_choice).toBe('auto');
    });

    it('does not let an explicit empty stop array shadow config.stop', async () => {
      const params = await modelHandler.params({ stop: ['CONFIG_STOP'] }, 'Hi', []);
      expect(params.stop).toEqual(['CONFIG_STOP']);
    });

    it('prefers explicit config.stop over the environment-derived stop argument', async () => {
      const params = await modelHandler.params({ stop: ['CONFIG_STOP'] }, 'Hi', [
        'ENVIRONMENT_STOP',
      ]);
      expect(params.stop).toEqual(['CONFIG_STOP']);
    });

    it('applies env-var fallbacks for max_tokens/temperature/top_p when not configured', async () => {
      const restore = mockProcessEnv({
        AWS_BEDROCK_MAX_TOKENS: '512',
        AWS_BEDROCK_TEMPERATURE: '0.2',
        AWS_BEDROCK_TOP_P: '0.8',
      });
      try {
        const params = await modelHandler.params({}, 'Hi', []);
        expect(params).toEqual({
          messages: [{ role: 'user', content: 'Hi' }],
          max_tokens: 512,
          temperature: 0.2,
          top_p: 0.8,
        });
      } finally {
        restore();
      }
    });
  });

  describe('output', () => {
    it('extracts content from the chat-completion response', () => {
      expect(modelHandler.output({}, { choices: [{ message: { content: 'final answer' } }] })).toBe(
        'final answer',
      );
    });

    it.each([undefined, true, false])(
      'renders separate reasoning with showThinking=%s',
      (showThinking) => {
        const response = {
          choices: [{ message: { content: 'answer', reasoning_content: 'steps' } }],
        };
        expect(modelHandler.output({ showThinking }, response)).toBe(
          showThinking === false ? 'answer' : 'Thinking: steps\n\nanswer',
        );
      },
    );

    it.each([null, undefined, ''])(
      'preserves separate reasoning without an answer (%s)',
      (content) => {
        const response = { choices: [{ message: { content, reasoning_content: 'steps' } }] };
        expect(modelHandler.output({}, response)).toBe('Thinking: steps');
        expect(modelHandler.output({ showThinking: true }, response)).toBe('Thinking: steps');
        expect(modelHandler.output({ showThinking: false }, response)).toBe(content);
      },
    );

    it.each([undefined, true, false])(
      'preserves tool-only and mixed output with separate reasoning and showThinking=%s',
      (showThinking) => {
        for (const content of [null, 'Let me check.']) {
          const response = {
            choices: [
              {
                message: {
                  content,
                  reasoning_content: 'steps',
                  tool_calls: [{ function: { name: 'calc', arguments: '{"x":1}' } }],
                },
              },
            ],
          };
          const parts = [
            ...(showThinking === false ? [] : ['Thinking: steps']),
            ...(content ? [content] : []),
            'Called function calc with arguments: {"x":1}',
          ];
          expect(modelHandler.output({ showThinking }, response)).toBe(parts.join('\n\n'));
        }
      },
    );

    it.each([undefined, null, '', 42, {}, []])(
      'leaves content unchanged for empty or non-string reasoning (%s)',
      (reasoning_content) => {
        expect(
          modelHandler.output(
            {},
            { choices: [{ message: { content: 'answer', reasoning_content } }] },
          ),
        ).toBe('answer');
      },
    );

    it('preserves inline reasoning when a separate reasoning field is also supplied', () => {
      const response = {
        choices: [
          { message: { content: '<think>inline steps</think>answer', reasoning_content: 'steps' } },
        ],
      };
      expect(modelHandler.output({}, response)).toBe(
        'Thinking: steps\n\n<think>inline steps</think>answer',
      );
      expect(modelHandler.output({ showThinking: false }, response)).toBe('answer');
    });

    it('returns reasoning verbatim by default and strips it when showThinking is false', () => {
      const withThink = { choices: [{ message: { content: '<think>steps</think>answer' } }] };
      const withReasoning = {
        choices: [{ message: { content: '<reasoning>steps</reasoning>answer' } }],
      };
      // Default: raw output preserved.
      expect(modelHandler.output({}, withThink)).toBe('<think>steps</think>answer');
      expect(modelHandler.output({}, withReasoning)).toBe('<reasoning>steps</reasoning>answer');
      // showThinking: false strips either tag style.
      expect(modelHandler.output({ showThinking: false }, withThink)).toBe('answer');
      expect(modelHandler.output({ showThinking: false }, withReasoning)).toBe('answer');
    });

    it('falls back to raw content when stripping a reasoning-only response would empty it', () => {
      // A reasoning-only/truncated turn must not become an empty string under showThinking:false.
      const reasoningOnly = {
        choices: [{ message: { content: '<think>only reasoning</think>' } }],
      };
      expect(modelHandler.output({ showThinking: false }, reasoningOnly)).toBe(
        '<think>only reasoning</think>',
      );
    });

    it('does not strip an unclosed reasoning tag', () => {
      const unclosed = { choices: [{ message: { content: '<think>truncated reasoning' } }] };
      expect(modelHandler.output({ showThinking: false }, unclosed)).toBe(
        '<think>truncated reasoning',
      );
    });

    it('does not truncate when a reasoning tag appears mid-message (only strips a leading block)', () => {
      // A code sample / preamble containing the tag must be preserved verbatim.
      const midMessage = {
        choices: [
          { message: { content: 'Here is an example: <think>not real reasoning</think> done.' } },
        ],
      };
      expect(modelHandler.output({ showThinking: false }, midMessage)).toBe(
        'Here is an example: <think>not real reasoning</think> done.',
      );
    });

    it('returns non-string content (e.g. multimodal blocks) unchanged', () => {
      const blocks = [{ type: 'text', text: 'hi' }];
      expect(
        modelHandler.output(
          {},
          { choices: [{ message: { content: blocks, reasoning_content: 'steps' } }] },
        ),
      ).toBe(blocks);
    });

    it('returns undefined when the response has no choices', () => {
      expect(modelHandler.output({}, {})).toBeUndefined();
    });

    it('renders tool calls', () => {
      const response = {
        choices: [
          {
            message: {
              content: '',
              tool_calls: [{ function: { name: 'calc', arguments: '{"x":1}' } }],
            },
          },
        ],
      };
      expect(modelHandler.output({}, response)).toBe(
        'Called function calc with arguments: {"x":1}',
      );
    });

    it('concatenates assistant content with tool calls when both are present', () => {
      const response = {
        choices: [
          {
            message: {
              content: 'Let me check.',
              tool_calls: [{ function: { name: 'calc', arguments: '{"x":1}' } }],
            },
          },
        ],
      };
      expect(modelHandler.output({}, response)).toBe(
        'Let me check.\n\nCalled function calc with arguments: {"x":1}',
      );
    });

    it('strips leading reasoning before rendering tool calls when showThinking is false', () => {
      const response = {
        choices: [
          {
            message: {
              content: '<think>private steps</think>Let me check.',
              tool_calls: [{ function: { name: 'calc', arguments: '{"x":1}' } }],
            },
          },
        ],
      };
      expect(modelHandler.output({ showThinking: false }, response)).toBe(
        'Let me check.\n\nCalled function calc with arguments: {"x":1}',
      );
    });

    it('strips whitespace-prefixed reasoning before rendering tool calls', () => {
      const response = {
        choices: [
          {
            message: {
              content: '\n  <reasoning>private steps</reasoning>Let me check.',
              tool_calls: [{ function: { name: 'calc', arguments: '{"x":1}' } }],
            },
          },
        ],
      };
      expect(modelHandler.output({ showThinking: false }, response)).toBe(
        'Let me check.\n\nCalled function calc with arguments: {"x":1}',
      );
    });

    it('ignores empty tool call arrays before stripping reasoning', () => {
      const response = {
        choices: [{ message: { content: '<think>steps</think>answer', tool_calls: [] } }],
      };
      expect(modelHandler.output({ showThinking: false }, response)).toBe('answer');
    });

    it('does not throw on a malformed tool_call missing its function field', () => {
      const response = { choices: [{ message: { content: '', tool_calls: [{ id: 'x' }] } }] };
      expect(() => modelHandler.output({}, response)).not.toThrow();
      expect(modelHandler.output({}, response)).toContain('Called function');
    });

    it('throws on an error response', () => {
      expect(() => modelHandler.output({}, { error: 'boom' })).toThrow('Bedrock API error: boom');
    });
  });

  describe('tokenUsage', () => {
    it('extracts usage from the OpenAI usage object', () => {
      expect(
        modelHandler.tokenUsage!(
          { usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 } },
          'prompt',
        ),
      ).toEqual({ prompt: 11, completion: 22, total: 33, numRequests: 1 });
    });

    it('returns undefined counts when usage is absent', () => {
      expect(modelHandler.tokenUsage!({}, 'prompt')).toEqual({
        prompt: undefined,
        completion: undefined,
        total: undefined,
        numRequests: 1,
      });
    });
  });
});

const OPENAI_COMPAT_MODEL_IDS = [
  'zai.glm-5',
  'zai.glm-4.7',
  'zai.glm-4.7-flash',
  'minimax.minimax-m2',
  'minimax.minimax-m2.1',
  'minimax.minimax-m2.5',
  'moonshotai.kimi-k2.5',
  'moonshot.kimi-k2-thinking',
  'nvidia.nemotron-nano-9b-v2',
  'nvidia.nemotron-nano-12b-v2',
  'nvidia.nemotron-nano-3-30b',
  'nvidia.nemotron-super-3-120b',
  'us-gov.nvidia.nemotron-nano-9b-v2',
  'us-gov.nvidia.nemotron-nano-12b-v2',
  'us-gov.nvidia.nemotron-nano-3-30b',
  'us-gov.nvidia.nemotron-super-3-120b',
  'google.gemma-3-4b-it',
  'google.gemma-3-12b-it',
  'google.gemma-3-27b-it',
  'us.writer.palmyra-x5-v1:0',
  'us.writer.palmyra-x4-v1:0',
  'writer.palmyra-vision-7b',
] as const;

describe('getHandlerForModel routing for OpenAI-compatible families', () => {
  it.each(['anthropic.claude-opus-4-7', 'anthropic.claude-opus-4-8', 'anthropic.claude-opus-5'])(
    'keeps IAM-native bare model %s on InvokeModel routes',
    (modelName) => {
      expect(getHandlerForModel(modelName)).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    },
  );

  it.each([
    'us.zai.glm-5',
    'global.zai.glm-5',
    'writer.palmyra-x5-v1:0',
    'writer.palmyra-x4-v1:0',
    'zai.glm-4.6',
    'google.gemma-4-31b',
  ])('rejects unsupported direct InvokeModel id %s', (modelName) => {
    expect(() => getHandlerForModel(modelName)).toThrow(
      `Unknown Amazon Bedrock model: ${modelName}`,
    );
  });

  it.each(OPENAI_COMPAT_MODEL_IDS)('registers and routes %s to OPENAI_COMPAT', (modelName) => {
    expect(AWS_BEDROCK_MODELS[modelName]).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    expect(getHandlerForModel(modelName)).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
  });

  it.each(['zai', 'minimax', 'moonshot', 'nvidia', 'writer', 'gemma'] as const)(
    'maps inference-profile ARN with inferenceModelType=%s to OPENAI_COMPAT',
    (inferenceModelType) => {
      const arn = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile';
      expect(getHandlerForModel(arn, { inferenceModelType })).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    },
  );
});
