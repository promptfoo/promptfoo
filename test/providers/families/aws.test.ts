import { afterEach, describe, expect, it } from 'vitest';
import { BedrockAnthropicMessagesProvider } from '../../../src/providers/bedrock/anthropicMessages';
import { AwsBedrockConverseProvider } from '../../../src/providers/bedrock/converse';
import { AwsBedrockCompletionProvider } from '../../../src/providers/bedrock/index';
import { awsProviderFactories } from '../../../src/providers/families/aws';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { mockProcessEnv } from '../../util/utils';

const bedrockFactory = awsProviderFactories.find((f) => f.test('bedrock:openai.gpt-5.5'))!;

// The aws factories ignore the context argument; an empty object satisfies the type.
const ctx = {} as any;

describe('aws bedrock provider factory routing', () => {
  let restoreEnv: (() => void) | undefined;

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = undefined;
  });

  it.each([
    ['bedrock:openai.gpt-6.2-astra', 'us-east-1'],
    ['bedrock:responses:openai.gpt-6.2-sol', 'us-east-1'],
    ['bedrock:openai.gpt-5.6-sol', 'us-east-2'],
    ['bedrock:openai.gpt-5.6-terra', 'us-west-2'],
    ['bedrock:openai.gpt-5.6-luna', 'us-east-1'],
    ['bedrock:openai.gpt-5.6-cyber', 'us-gov-east-1'],
    ['bedrock:openai.gpt-5.5', 'us-east-2'],
    ['bedrock:openai.gpt-5.4', 'us-west-2'],
  ])('routes frontier id %s to the OpenAI Responses provider', async (id, region) => {
    const provider = await bedrockFactory.create(
      id,
      { config: { region, apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    expect((provider as any).config.apiBaseUrl).toBe(
      `https://bedrock-mantle.${region}.api.aws/openai/v1`,
    );
    expect(provider.id()).toBe(id);
  });

  it('routes xai.grok ids to the Responses provider on the us-west-2 mantle endpoint', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:xai.grok-4.3',
      { config: { apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    expect((provider as any).config.apiBaseUrl).toBe(
      'https://bedrock-mantle.us-west-2.api.aws/openai/v1',
    );
    expect(provider.id()).toBe('bedrock:xai.grok-4.3');
  });

  it.each(['bedrock:converse:xai.grok-4.3', 'bedrock:completion:xai.grok-4.3'])(
    'routes the explicit %s form to the Grok mantle Responses provider',
    async (id) => {
      const provider = await bedrockFactory.create(id, { config: { apiKey: 'bedrock-key' } }, ctx);
      expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
      expect((provider as any).config.apiBaseUrl).toBe(
        'https://bedrock-mantle.us-west-2.api.aws/openai/v1',
      );
    },
  );

  it('rejects prefixed Grok ids that have no native inference profile', async () => {
    // grok-4.3 is mantle-only: AWS publishes no `us.`/`global.` profile for it.
    await expect(
      bedrockFactory.create(
        'bedrock:converse:us.xai.grok-4.3',
        { config: { apiKey: 'bedrock-key' } },
        ctx,
      ),
    ).rejects.toThrow(/is not a valid Grok mantle id/);
  });

  it('rejects prefixed Grok ids before mantle chat routing', async () => {
    // Inference profiles are never mantle ids, even for a model that has one, so an explicit
    // bedrock:mantle: request must fail rather than 404 against the mantle endpoint.
    for (const id of ['bedrock:mantle:us.xai.grok-4.3', 'bedrock:mantle:us.xai.grok-4.6']) {
      await expect(
        bedrockFactory.create(id, { config: { apiKey: 'bedrock-key' } }, ctx),
      ).rejects.toThrow(/is not a valid Grok mantle id/);
    }
  });

  it.each(['bedrock:us.xai.grok-4.6', 'bedrock:global.xai.grok-4.6'])(
    'routes the Grok 4.6 inference profile %s to the native InvokeModel provider',
    async (id) => {
      // Verified live 2026-08-31: grok-4.6 reports inferenceTypesSupported
      // ["INFERENCE_PROFILE"] and its profiles answer InvokeModel/Converse with ordinary AWS
      // credentials — no mantle bearer token. It must not be routed to the mantle endpoint.
      const provider = await bedrockFactory.create(id, { config: { region: 'us-west-2' } }, ctx);
      expect(provider).not.toBeInstanceOf(OpenAiResponsesProvider);
      expect((provider as any).config?.apiBaseUrl).toBeUndefined();
      expect(provider.id()).toBe(id);
    },
  );

  it('routes the explicit converse form of a Grok 4.6 profile to the Converse provider', async () => {
    const { AwsBedrockConverseProvider } = await import('../../../src/providers/bedrock/converse');
    const provider = await bedrockFactory.create(
      'bedrock:converse:us.xai.grok-4.6',
      { config: { region: 'us-west-2' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(AwsBedrockConverseProvider);
  });

  it('keeps the bare xai.grok-4.6 id on the mantle Responses path', async () => {
    // The bare id has no on-demand throughput on InvokeModel, but mantle does serve it.
    const provider = await bedrockFactory.create(
      'bedrock:xai.grok-4.6',
      { config: { apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    expect((provider as any).config.apiBaseUrl).toBe(
      'https://bedrock-mantle.us-west-2.api.aws/openai/v1',
    );
  });

  it('routes bedrock:mantle:<id> to the Chat Completions provider on the mantle /v1 endpoint', async () => {
    // Mantle-only chat models (zai.glm-4.6, deepseek.v3.1, gemma-4, qwen *-instruct ids) are not
    // served by InvokeModel/Converse; bedrock:mantle:<id> reaches them via Chat Completions.
    const { BedrockMantleChatProvider } = await import('../../../src/providers/bedrock/mantleChat');
    const provider = await bedrockFactory.create(
      'bedrock:mantle:zai.glm-4.6',
      { config: { region: 'us-west-2', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockMantleChatProvider);
    expect((provider as any).config.apiBaseUrl).toBe('https://bedrock-mantle.us-west-2.api.aws/v1');
    expect(provider.id()).toBe('bedrock:mantle:zai.glm-4.6');
  });

  it('routes bedrock:mantle:xai.grok-4.3 to the Chat Completions provider', async () => {
    const { BedrockMantleChatProvider } = await import('../../../src/providers/bedrock/mantleChat');
    const provider = await bedrockFactory.create(
      'bedrock:mantle:xai.grok-4.3',
      { config: { apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockMantleChatProvider);
    expect((provider as any).config.apiBaseUrl).toBe(
      'https://bedrock-mantle.us-west-2.api.aws/openai/v1',
    );
  });

  it('preserves a colon-containing model id after the mantle: subtype', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:mantle:openai.gpt-oss-20b-1:0',
      { config: { apiKey: 'bedrock-key' } },
      ctx,
    );
    expect((provider as any).modelName).toBe('openai.gpt-oss-20b-1:0');
  });

  it('routes gpt-oss ids to the InvokeModel completion provider', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:openai.gpt-oss-120b-1:0',
      { config: { region: 'us-east-2' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(AwsBedrockCompletionProvider);
  });

  it('keeps the bare Fable model on the Bedrock Runtime provider', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:anthropic.claude-fable-5',
      { config: { region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(AwsBedrockCompletionProvider);
  });

  it('routes the short Haiku 4.5 ID to Mantle Messages', async () => {
    const id = 'bedrock:anthropic.claude-haiku-4-5';
    const provider = await bedrockFactory.create(id, { config: { region: 'eu-west-1' } }, ctx);
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
    expect(provider.id()).toBe(id);
    expect((provider as BedrockAnthropicMessagesProvider).getApiBaseUrl()).toBe(
      'https://bedrock-mantle.eu-west-1.api.aws/anthropic',
    );
  });

  it.each(['anthropic.claude-opus-4-7', 'anthropic.claude-opus-4-8', 'anthropic.claude-opus-5'])(
    'keeps %s on IAM-native routes with Messages as an explicit opt-in',
    async (model) => {
      const bare = await bedrockFactory.create(
        `bedrock:${model}`,
        { config: { region: 'us-east-1' } },
        ctx,
      );
      const converse = await bedrockFactory.create(
        `bedrock:converse:${model}`,
        { config: { region: 'us-east-1' } },
        ctx,
      );
      const completion = await bedrockFactory.create(
        `bedrock:completion:${model}`,
        { config: { region: 'us-east-1' } },
        ctx,
      );
      const messages = await bedrockFactory.create(
        `bedrock:messages:${model}`,
        { config: { region: 'us-east-1', apiKey: 'bedrock-key' } },
        ctx,
      );

      expect(bare).toBeInstanceOf(AwsBedrockCompletionProvider);
      expect(converse).toBeInstanceOf(AwsBedrockConverseProvider);
      expect(completion).toBeInstanceOf(AwsBedrockCompletionProvider);
      expect(messages).toBeInstanceOf(BedrockAnthropicMessagesProvider);
    },
  );

  it('routes bare Mythos to the Bedrock Anthropic Messages endpoint', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:anthropic.claude-mythos-5',
      { config: { region: 'us-east-1', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
    expect((provider as any).getApiBaseUrl()).toBe(
      'https://bedrock-mantle.us-east-1.api.aws/anthropic',
    );
    expect(provider.id()).toBe('bedrock:anthropic.claude-mythos-5');
  });

  it.each([
    'anthropic.claude-mythos-5-1',
    'global.anthropic.claude-fable-5-1',
    'us.anthropic.claude-fable-5-1',
    'global.anthropic.claude-mythos-5-1',
    'us.anthropic.claude-mythos-5-1',
    'global.anthropic.claude-fable-5-2',
    'us.anthropic.claude-fable-5-2',
    'global.anthropic.claude-mythos-5-2',
    'us.anthropic.claude-mythos-5-2',
  ])('keeps %s on Bedrock Runtime', async (model) => {
    const provider = await bedrockFactory.create(
      `bedrock:${model}`,
      { config: { region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(AwsBedrockCompletionProvider);
  });

  it.each([
    'bedrock:messages:global.anthropic.claude-mythos-5-1',
    'bedrock:messages:us.anthropic.claude-mythos-5-1',
    'bedrock:messages:global.anthropic.claude-fable-5-1',
    'bedrock:messages:us.anthropic.claude-fable-5-1',
    'bedrock:messages:global.anthropic.claude-fable-5-2',
    'bedrock:messages:us.anthropic.claude-fable-5-2',
    'bedrock:messages:global.anthropic.claude-mythos-5-2',
    'bedrock:messages:us.anthropic.claude-mythos-5-2',
    'bedrock:messages:ca.anthropic.claude-haiku-5-5',
    'bedrock:messages:eu.anthropic.claude-opus-4-8',
    'bedrock:messages:in.anthropic.claude-haiku-4-5-20251001-v1:0',
  ])('routes %s through Anthropic Messages', async (providerPath) => {
    const provider = await bedrockFactory.create(
      providerPath,
      { config: { region: 'us-east-1', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
    expect(provider.id()).toBe(providerPath);
    expect((provider as BedrockAnthropicMessagesProvider).getApiBaseUrl()).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic',
    );
  });

  it.each(['fable-5-1', 'mythos-5-1', 'fable-5-2', 'mythos-5-2'])(
    'routes %s through Converse',
    async (model) => {
      const provider = await bedrockFactory.create(
        `bedrock:converse:global.anthropic.claude-${model}`,
        {},
        ctx,
      );
      expect(provider).toBeInstanceOf(AwsBedrockConverseProvider);
    },
  );

  it.each([
    [
      'anthropic.claude-opus-5',
      'ap-northeast-2',
      'https://bedrock-runtime.ap-northeast-2.amazonaws.com/anthropic',
    ],
    [
      'anthropic.claude-sonnet-5',
      'ap-southeast-1',
      'https://bedrock-runtime.ap-southeast-1.amazonaws.com/anthropic',
    ],
    [
      'anthropic.claude-opus-5-5',
      'eu-west-2',
      'https://bedrock-runtime.eu-west-2.amazonaws.com/anthropic',
    ],
    [
      'anthropic.claude-haiku-4-5',
      'us-east-1',
      'https://bedrock-mantle.us-east-1.api.aws/anthropic',
    ],
  ])('routes the bare Messages model %s in %s', async (model, region, expectedUrl) => {
    const provider = await bedrockFactory.create(
      `bedrock:messages:${model}`,
      { config: { region, apiKey: 'bedrock-key' } },
      ctx,
    );
    expect((provider as BedrockAnthropicMessagesProvider).getApiBaseUrl()).toBe(expectedUrl);
  });

  it('rejects a Messages profile that AWS does not publish for the model', async () => {
    await expect(
      bedrockFactory.create('bedrock:messages:ca.anthropic.claude-opus-5', {}, ctx),
    ).rejects.toThrow(/not supported by the Anthropic Messages provider/);
  });

  it.each(['mythos-5-1', 'fable-5-2', 'mythos-5-2'])(
    'requires an inference profile for %s Messages',
    async (model) => {
      await expect(
        bedrockFactory.create(`bedrock:messages:anthropic.claude-${model}`, {}, ctx),
      ).rejects.toThrow(/Check the AWS model card/);
    },
  );

  it('supports the explicit messages form for Bedrock Fable', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:messages:anthropic.claude-fable-5',
      { config: { apiKey: 'bedrock-key', region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
  });

  it('supports the explicit messages form for Bedrock Mythos', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:messages:anthropic.claude-mythos-5',
      { config: { apiKey: 'bedrock-key', region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
  });

  it.each([
    'anthropic.claude-mythos-preview',
    'anthropic.claude-opus-4-7',
    'anthropic.claude-opus-4-8',
  ])('supports the explicit messages form for Bedrock %s', async (model) => {
    const provider = await bedrockFactory.create(
      `bedrock:messages:${model}`,
      { config: { apiKey: 'bedrock-key', region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
  });

  it.each(['converse', 'completion'])(
    'rejects the legacy %s API for Bedrock Mythos with a clear error',
    async (modelType) => {
      await expect(
        bedrockFactory.create(
          `bedrock:${modelType}:anthropic.claude-mythos-5`,
          { config: { apiKey: 'bedrock-key' } },
          ctx,
        ),
      ).rejects.toThrow(/Anthropic Messages API/);
    },
  );

  it('routes the converse: form of Bedrock Fable to the Converse provider', async () => {
    // Unlike Mythos, Fable does not require the Anthropic Messages endpoint, so the
    // explicit converse: form keeps resolving to the native Converse provider.
    const provider = await bedrockFactory.create(
      'bedrock:converse:anthropic.claude-fable-5',
      { config: { region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(AwsBedrockConverseProvider);
  });

  it.each([
    'bedrock:us.anthropic.claude-mythos-5',
    'bedrock:converse:global.anthropic.claude-mythos-5',
    'bedrock:completion:us.anthropic.claude-mythos-5',
  ])('rejects unsupported prefixed Mythos ID %s', async (providerPath) => {
    await expect(
      bedrockFactory.create(providerPath, { config: { apiKey: 'bedrock-key' } }, ctx),
    ).rejects.toThrow(/does not support geo or global inference IDs/);
  });

  it('rejects unknown Anthropic Messages models instead of falling through to InvokeModel', async () => {
    await expect(
      bedrockFactory.create(
        'bedrock:messages:anthropic.claude-sonnet-4-6',
        { config: { apiKey: 'bedrock-key' } },
        ctx,
      ),
    ).rejects.toThrow(/not supported by the Anthropic Messages provider/);
  });

  it('allows frontier ids to use the AWS credential chain without a Bedrock API key', async () => {
    restoreEnv = mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: undefined });
    await expect(
      bedrockFactory.create('bedrock:openai.gpt-5.5', { config: { region: 'us-east-2' } }, ctx),
    ).resolves.toBeInstanceOf(OpenAiResponsesProvider);
  });

  it('routes the converse: form of a frontier id to the Responses provider on the mantle endpoint', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:converse:openai.gpt-5.5',
      { config: { region: 'us-east-2', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    expect((provider as any).config.apiBaseUrl).toBe(
      'https://bedrock-mantle.us-east-2.api.aws/openai/v1',
    );
  });

  it('routes the completion: form of a frontier id to the Responses provider on the mantle endpoint', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:completion:openai.gpt-5.4',
      { config: { region: 'us-west-2', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    expect((provider as any).config.apiBaseUrl).toBe(
      'https://bedrock-mantle.us-west-2.api.aws/openai/v1',
    );
  });

  it.each([
    'bedrock:converse:anthropic.claude-3-5-haiku-20241022-v1:0',
    'bedrock:converse:us.anthropic.claude-3-5-haiku-20241022-v1:0',
    'bedrock:kb:eu.anthropic.claude-3-5-haiku-20241022-v1:0',
    'bedrock:knowledge-base:eu.anthropic.claude-3-5-haiku-20241022-v1:0',
  ])(
    'rejects a retired model on the explicit Converse and knowledge base routes (%s)',
    async (providerPath) => {
      await expect(
        bedrockFactory.create(providerPath, { config: { region: 'us-east-1' } }, ctx),
      ).rejects.toThrow(/Unknown Amazon Bedrock model/);
    },
  );

  it.each(['kb', 'knowledge-base'])(
    'validates the modelArn override on the %s route',
    async (route) => {
      const modelArn =
        'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-opus-20240229-v1:0';
      await expect(
        bedrockFactory.create(
          `bedrock:${route}:default`,
          { config: { knowledgeBaseId: 'kb-123', modelArn } },
          ctx,
        ),
      ).rejects.toThrow(`Unknown Amazon Bedrock model: ${modelArn}`);
    },
  );

  it('allows an active modelArn to override a retired knowledge-base route model', async () => {
    const modelArn = 'arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-lite-v1:0';
    await expect(
      bedrockFactory.create(
        'bedrock:kb:eu.anthropic.claude-3-5-haiku-20241022-v1:0',
        { config: { knowledgeBaseId: 'kb-123', modelArn } },
        ctx,
      ),
    ).resolves.toHaveProperty('kbConfig.modelArn', modelArn);
  });

  it('still allows a Converse model AWS continues to serve', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:converse:us.anthropic.claude-sonnet-4-6',
      { config: { region: 'us-east-1' } },
      ctx,
    );
    expect(provider).toBeDefined();
  });

  it('routes the completion: form of a gpt-oss id to the InvokeModel completion provider (not Responses)', async () => {
    const provider = await bedrockFactory.create(
      'bedrock:completion:openai.gpt-oss-120b-1:0',
      { config: { region: 'us-east-2' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(AwsBedrockCompletionProvider);
    expect(provider).not.toBeInstanceOf(OpenAiResponsesProvider);
  });

  // The frontier check must not hijack sub-typed forms whose model segment merely contains
  // "openai." — they must reach their own handlers (kb / embeddings / agents), not Responses.
  it.each([
    ['bedrock:kb:openai.gpt-5.5', 'AwsBedrockKnowledgeBaseProvider'],
    ['bedrock:knowledge-base:openai.gpt-5.5', 'AwsBedrockKnowledgeBaseProvider'],
    ['bedrock:embeddings:openai.embed-foo', 'AwsBedrockEmbeddingProvider'],
    ['bedrock:embedding:openai.embed-foo', 'AwsBedrockEmbeddingProvider'],
    ['bedrock:agents:my-openai.agent', 'AwsBedrockAgentsProvider'],
  ])('does not hijack %s to the Responses provider', async (providerPath, expectedClass) => {
    restoreEnv = mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'env-bedrock-key' });
    const provider = await bedrockFactory.create(
      providerPath,
      { config: { region: 'us-east-2', knowledgeBaseId: 'KB123', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).not.toBeInstanceOf(OpenAiResponsesProvider);
    expect(provider.constructor.name).toBe(expectedClass);
  });

  it.each([
    'bedrock:us.openai.gpt-5.5',
    'bedrock:eu.openai.gpt-5.4',
    'bedrock:global.openai.gpt-5.5',
  ])(
    'rejects region/geo-prefixed frontier id %s with a clear error pointing at the bare id',
    async (providerPath) => {
      // These older IDs retain their existing Mantle Responses guidance.
      restoreEnv = mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'env-bedrock-key' });
      const provider = await bedrockFactory.create(providerPath, { config: {} }, ctx);
      expect(provider).not.toBeInstanceOf(OpenAiResponsesProvider);
      await expect(provider.callApi('hi')).rejects.toThrow(
        /Responses API.*bedrock:openai\.gpt-5\./s,
      );
    },
  );

  it('rejects prefixed Grok ids before native Converse routing', async () => {
    await expect(
      bedrockFactory.create(
        'bedrock:converse:us.xai.grok-4.3',
        { config: { apiKey: 'bedrock-key' } },
        ctx,
      ),
    ).rejects.toThrow(/Use the bare "bedrock:xai.grok-4.3" id/);
  });

  it.each([
    ['sol', 'us-east-1'],
    ['terra', 'us-east-1'],
    ['luna', 'us-east-1'],
    ['cyber', 'us-gov-east-1'],
  ])('routes explicit GPT-5.6 %s to Mantle Chat', async (tier, region) => {
    const { BedrockMantleChatProvider } = await import('../../../src/providers/bedrock/mantleChat');
    const provider = await bedrockFactory.create(
      `bedrock:mantle:openai.gpt-5.6-${tier}`,
      { config: { apiKey: 'bedrock-key', region } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockMantleChatProvider);
    expect(provider.id()).toBe(`bedrock:mantle:openai.gpt-5.6-${tier}`);
    expect(provider).toMatchObject({
      config: { apiBaseUrl: `https://bedrock-mantle.${region}.api.aws/openai/v1` },
    });
  });

  it('routes bare Mythos Preview to the Bedrock Anthropic Messages endpoint', async () => {
    const model = 'anthropic.claude-mythos-preview';
    const provider = await bedrockFactory.create(
      `bedrock:${model}`,
      { config: { region: 'us-east-1', apiKey: 'bedrock-key' } },
      ctx,
    );
    expect(provider).toBeInstanceOf(BedrockAnthropicMessagesProvider);
    expect((provider as any).getApiBaseUrl()).toBe(
      'https://bedrock-mantle.us-east-1.api.aws/anthropic',
    );
  });

  it.each(['us.openai.gpt-5.6-sol', 'global.openai.gpt-5.6-terra', 'in.openai.gpt-5.6-luna'])(
    'preserves the explicit Converse profile %s and explains unsupported Invoke use',
    async (model) => {
      const converse = await bedrockFactory.create(`bedrock:converse:${model}`, {}, ctx);
      expect(converse).toBeInstanceOf(AwsBedrockConverseProvider);
      expect((converse as AwsBedrockConverseProvider).modelName).toBe(model);

      const invoke = await bedrockFactory.create(`bedrock:${model}`, {}, ctx);
      await expect(invoke.callApi('hello')).rejects.toThrow(`bedrock:converse:${model}`);
    },
  );

  it.each([
    ['bedrock:amazon.nova-reel-v1:0', 'amazon.nova-reel-v1:0'],
    ['bedrock:amazon.nova-reel-v1:1', 'amazon.nova-reel-v1:1'],
    ['bedrock:video:amazon.nova-reel-v1:1', 'amazon.nova-reel-v1:1'],
  ])('preserves the selected Reel ID for %s', async (selector, model) => {
    const { NovaReelVideoProvider } = await import('../../../src/providers/bedrock/nova-reel');
    const provider = await bedrockFactory.create(selector, {}, ctx);
    expect(provider).toBeInstanceOf(NovaReelVideoProvider);
    expect((provider as InstanceType<typeof NovaReelVideoProvider>).modelName).toBe(model);
  });
});
