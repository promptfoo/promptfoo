import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions/index';
import { withCacheEnabled } from '../../../src/cache';
import {
  AwsBedrockCompletionProvider,
  BEDROCK_MODEL,
  getHandlerForModel,
} from '../../../src/providers/bedrock/index';
import { awsProviderFactories } from '../../../src/providers/families/aws';
import * as files from '../../../src/util/file';
import { createTempDir, removeTempDir } from '../../util/utils';

aroundEach((run) => withCacheEnabled(false, run));
afterEach(() => vi.restoreAllMocks());

const factory = awsProviderFactories.find((candidate) => candidate.test('bedrock:'))!;
const PROFILE = 'us.twelvelabs.pegasus-1-5-v1:0';

function mockInvoke(provider: AwsBedrockCompletionProvider, response: unknown) {
  const json = JSON.stringify(response);
  const invokeModel = vi.fn().mockResolvedValue({
    body: Object.assign(new TextEncoder().encode(json), { transformToString: () => json }),
  });
  vi.spyOn(provider, 'getBedrockInstance').mockResolvedValue({ invokeModel, config: {} } as any);
  return invokeModel;
}

function context(vars: Record<string, string | Record<string, string>>) {
  return { vars, prompt: { raw: 'prompt', label: 'prompt' } };
}

describe('TwelveLabs Pegasus 1.2 on Bedrock InvokeModel', () => {
  const model = 'twelvelabs.pegasus-1-2-v1:0';

  it.each(['', 'apac.', 'eu.', 'us.', 'global.'])(
    'routes the %s ID to InvokeModel',
    async (prefix) => {
      const id = prefix + model;
      expect(getHandlerForModel(id)).toBe(BEDROCK_MODEL.TWELVELABS_PEGASUS);
      await expect(factory.create(`bedrock:converse:${id}`, {}, {})).rejects.toThrow(
        'Pegasus 1.2 requires InvokeModel',
      );
    },
  );

  it.each([model, 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123'])(
    'accepts an S3 location without a bucket owner and reports truncation via %s',
    async (id) => {
      const config = {
        region: 'us-east-1',
        inferenceModelType: 'twelvelabs' as const,
        mediaSource: { s3Location: { uri: 's3://fixture-bucket/intro.mp4' } },
        responseFormat: { jsonSchema: { type: 'object' } },
        maxOutputTokens: 64,
      };
      const provider = new AwsBedrockCompletionProvider(id, { config });
      const invoke = mockInvoke(provider, { message: '{"summary":', finishReason: 'length' });
      const result = await provider.callApi('Summarize');
      expect(JSON.parse(invoke.mock.calls[0][0].body)).toEqual({
        inputPrompt: 'Summarize',
        mediaSource: config.mediaSource,
        responseFormat: config.responseFormat,
        maxOutputTokens: 64,
      });
      expect(result).toMatchObject({ output: '{"summary":', finishReason: 'length' });
      expect(result.cost).toBeUndefined();
    },
  );

  it('rejects Pegasus 1.5 options before dispatch', async () => {
    const config = { region: 'us-east-1', mediaSource: { base64String: 'AAAA' }, start_time: 0 };
    const provider = new AwsBedrockCompletionProvider('us.' + model, { config });
    const invoke = mockInvoke(provider, {});
    await expect(provider.callApi('Describe')).rejects.toThrow('require TwelveLabs Pegasus 1.5');
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('TwelveLabs Pegasus 1.5 on Bedrock InvokeModel', () => {
  it.each([PROFILE, 'global.twelvelabs.pegasus-1-5-v1:0'])('routes %s to Pegasus', (model) => {
    expect(getHandlerForModel(model)).toBe(BEDROCK_MODEL.TWELVELABS_PEGASUS);
  });

  it('rejects the bare model ID with the supported inference profiles', async () => {
    const bare = 'twelvelabs.pegasus-1-5-v1:0';
    expect(() => getHandlerForModel(bare)).toThrow(
      `Use "bedrock:us.${bare}" or "bedrock:global.${bare}"`,
    );
    await expect(factory.create(`bedrock:converse:${bare}`, {}, {} as never)).rejects.toThrow(
      'requires a cross-region inference profile',
    );
  });

  it.each(['converse', 'runtime:chat', 'runtime:responses'])(
    'rejects the %s route before dispatch',
    async (mode) => {
      for (const id of [
        PROFILE,
        'global.twelvelabs.pegasus-1-5-v1:0',
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/' + PROFILE,
      ]) {
        await expect(factory.create('bedrock:' + mode + ':' + id, {}, {})).rejects.toThrow(
          'Pegasus 1.5 requires InvokeModel',
        );
      }
    },
  );

  it.each(['chat', 'responses'])('checks the runtime %s passthrough model', async (mode) => {
    await expect(
      factory.create(
        'bedrock:runtime:' + mode + ':us.moonshotai.kimi-k3.1',
        { config: { passthrough: { model: PROFILE } } },
        {},
      ),
    ).rejects.toThrow('Pegasus 1.5 requires InvokeModel');
  });

  it('loads the profile through the default bedrock: selector', async () => {
    const provider = await factory.create(`bedrock:${PROFILE}`, {}, {} as never);
    expect(provider).toBeInstanceOf(AwsBedrockCompletionProvider);
    expect(provider.id()).toBe(`bedrock:${PROFILE}`);
  });

  it('sends the prompt with a base64 video rendered from test vars', async () => {
    const provider = new AwsBedrockCompletionProvider(PROFILE, {
      config: {
        region: 'us-east-1',
        mediaSource: { base64String: '{{ video }}' },
        temperature: 0,
        maxOutputTokens: 512,
      } as any,
    });
    const invokeModel = mockInvoke(provider, {
      input_tokens: 131,
      output_tokens: 37,
      message: 'A red square moves right.',
      stopReason: 'stop',
    });

    const result = await provider.callApi('Describe the clip', context({ video: 'AAAAGGZ0eXA=' }));

    expect(invokeModel).toHaveBeenCalledTimes(1);
    const request = invokeModel.mock.calls[0][0];
    expect(request.modelId).toBe(PROFILE);
    expect(JSON.parse(request.body)).toEqual({
      inputPrompt: 'Describe the clip',
      mediaSource: { base64String: 'AAAAGGZ0eXA=' },
      temperature: 0,
      maxOutputTokens: 512,
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('A red square moves right.');
    expect(result.finishReason).toBe('stop');
    expect(result.tokenUsage).toEqual({ prompt: 131, completion: 37, total: 168, numRequests: 1 });
    // AWS bills Pegasus per second of video, which the response does not report.
    expect(result.cost).toBeUndefined();
  });

  it('forwards an S3 source, clip bounds, and a schema from a static file', async ({
    onTestFinished,
  }) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const schemaPath = path.join(dir, 'response.json');
    const responseFormat = {
      type: 'json_schema',
      jsonSchema: { type: 'object', properties: { summary: { type: 'string' } } },
    };
    await writeFile(schemaPath, JSON.stringify(responseFormat));
    const provider = new AwsBedrockCompletionProvider(PROFILE, {
      config: {
        region: 'us-east-1',
        mediaSource: {
          s3Location: { uri: 's3://fixture-bucket/{{ clip }}.mp4', bucketOwner: '123456789012' },
        },
        start_time: 2,
        end_time: 8.5,
        responseFormat: 'file://' + schemaPath,
      } as any,
    });
    const invokeModel = mockInvoke(provider, { message: '{"summary":"ok"}', stopReason: 'stop' });
    const load = vi.spyOn(files, 'maybeLoadFromExternalFileWithVars');

    const result = await provider.callApi('Summarize', context({ clip: 'intro' }));

    expect(load).toHaveBeenCalledWith('file://' + schemaPath);
    expect(JSON.parse(invokeModel.mock.calls[0][0].body)).toEqual({
      inputPrompt: 'Summarize',
      mediaSource: {
        s3Location: { uri: 's3://fixture-bucket/intro.mp4', bucketOwner: '123456789012' },
      },
      responseFormat,
      start_time: 2,
      end_time: 8.5,
    });
    expect(result.output).toBe('{"summary":"ok"}');
    expect(result.tokenUsage).toEqual({ numRequests: 1 });
  });

  it('omits the prompt and returns segments in time-based metadata mode', async () => {
    const segment_definitions = [
      {
        id: 'scenes',
        description: 'What is on screen',
        fields: [{ name: 'summary', type: 'string', description: 'What happens' }],
      },
    ];
    const provider = new AwsBedrockCompletionProvider(PROFILE, {
      config: {
        region: 'us-east-1',
        mediaSource: { base64String: 'AAAA' },
        analysis_mode: 'time_based_metadata',
        maxOutputTokens: 2048,
        segment_time_format: 'seconds',
        segment_definitions,
      } as any,
    });
    const segments = [{ start_sec: 0, end_sec: 6, summary: 'A red square moves right.' }];
    const invokeModel = mockInvoke(provider, {
      segments,
      definition_errors: [],
      input_tokens: 1880,
      output_tokens: 89,
      stopReason: 'length',
      finish_reason: 'length',
    });

    const result = await provider.callApi('ignored', context({}));

    const body = JSON.parse(invokeModel.mock.calls[0][0].body);
    expect(body).not.toHaveProperty('inputPrompt');
    expect(body).toEqual({
      mediaSource: { base64String: 'AAAA' },
      analysis_mode: 'time_based_metadata',
      maxOutputTokens: 2048,
      segment_time_format: 'seconds',
      segment_definitions,
    });
    expect(result.output).toEqual({ segments, definition_errors: [] });
    expect(result.finishReason).toBe('length');
    expect(result.tokenUsage).toEqual({
      prompt: 1880,
      completion: 89,
      total: 1969,
      numRequests: 1,
    });
  });

  it.each([
    ['general', { message: 'A red square' }],
    ['time_based_metadata', { segments: [{ start_sec: 0, end_sec: 6, summary: 'A red square' }] }],
  ] as const)('fails not-finish-reason for truncated %s output', async (analysis_mode, output) => {
    const config = { region: 'us-east-1', mediaSource: { base64String: 'AAAA' }, analysis_mode };
    const provider = new AwsBedrockCompletionProvider(PROFILE, { config });
    mockInvoke(provider, { ...output, stopReason: 'length' });
    const grade = await runAssertion({
      assertion: { type: 'not-finish-reason', value: 'length' },
      test: {},
      providerResponse: await provider.callApi('Describe'),
    });
    expect(grade).toMatchObject({ pass: false, score: 0 });
  });

  it.each([
    ['responseFormat', '{{ schema.uri }}'],
    ['responseFormat', 'file://{{ schema.path }}'],
    ['segment_definitions', '{{ schema.uri }}'],
    ['segment_definitions', 'file://{{ schema.path }}'],
  ])('prevents test variables from selecting a local %s file via %s', async (field, template) => {
    const config = {
      region: 'us-east-1',
      mediaSource: { base64String: 'AAAA' },
      [field]: template,
    };
    const provider = new AwsBedrockCompletionProvider(PROFILE, { config });
    const invoke = mockInvoke(provider, {});
    const load = vi.spyOn(files, 'maybeLoadFromExternalFileWithVars');
    const vars = { schema: { uri: 'file://package.json', path: 'package.json' } };
    await expect(provider.callApi('Describe', context(vars))).rejects.toThrow('static file://');
    expect(load).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  async function expectRejectedMedia(mediaSource: unknown, message: string) {
    const config = { region: 'us-east-1', mediaSource };
    const provider = new AwsBedrockCompletionProvider(PROFILE, { config });
    const invoke = mockInvoke(provider, { message: 'unused' });
    await expect(provider.callApi('Describe', context({}))).rejects.toThrow(message);
    expect(invoke).not.toHaveBeenCalled();
  }

  it.each([
    ['no media source', undefined],
    ['an empty base64 string', { base64String: '' }],
    ['a video template whose var is missing', { base64String: '{{ video }}' }],
    ['an S3 location without a URI', { s3Location: { bucketOwner: '123456789012' } }],
    ['a blank URI', { s3Location: { uri: '   ', bucketOwner: '123456789012' } }],
  ])('rejects %s before invoking Bedrock', async (_label, mediaSource) => {
    await expectRejectedMedia(
      mediaSource,
      'TwelveLabs Pegasus requires config.mediaSource with a non-empty base64String or s3Location.uri.',
    );
  });

  const uri = 's3://fixture-bucket/clip.mp4';
  it.each([undefined, '', '   ', '{{ owner }}'])(
    'rejects a missing S3 bucket owner (%s) before invoking Bedrock',
    async (bucketOwner) => {
      await expectRejectedMedia({ s3Location: { uri, bucketOwner } }, 's3Location.bucketOwner');
    },
  );

  it('rejects ambiguous video sources', async () => {
    await expectRejectedMedia(
      { base64String: 'AAAA', s3Location: { uri, bucketOwner: '123456789012' } },
      'only one video source',
    );
  });

  it.each([
    `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${PROFILE}`,
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/video-eval',
  ])('sends a Pegasus body through the profile ARN %s', async (arn) => {
    const config = {
      region: 'us-east-1',
      inferenceModelType: 'twelvelabs',
      mediaSource: { base64String: 'AAAA' },
    } as any;
    expect(getHandlerForModel(arn, config)).toBe(BEDROCK_MODEL.TWELVELABS_PEGASUS);
    const provider = new AwsBedrockCompletionProvider(arn, { config });
    const invokeModel = mockInvoke(provider, { message: 'ok', stopReason: 'stop' });

    const result = await provider.callApi('Describe', context({}));

    expect(invokeModel.mock.calls[0][0].modelId).toBe(arn);
    expect(JSON.parse(invokeModel.mock.calls[0][0].body)).toEqual({
      inputPrompt: 'Describe',
      mediaSource: { base64String: 'AAAA' },
    });
    expect(result.output).toBe('ok');
  });
});
