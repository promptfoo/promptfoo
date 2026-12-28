import { dereference } from '@apidevtools/json-schema-ref-parser';
import Ajv2020, { type AnySchemaObject } from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { BLOB_MAX_BASE64_SIZE } from '../../src/blobs/constants';
import { createServerOpenApiDocument } from '../../src/openapi/server';
import { EvalSchemas } from '../../src/types/api/eval';
import { TestCaseGenerationSchema } from '../../src/types/api/redteam';

const document = createServerOpenApiDocument();
await dereference(document);
const paths = document.paths!;
const ajv = new Ajv2020({ strict: false, validateFormats: false });

function mediaSchema(body: unknown, mediaType = 'application/json') {
  return (body as { content: Record<string, { schema: AnySchemaObject }> }).content[mediaType]
    .schema;
}

function requestSchema(path: string) {
  return mediaSchema(paths[path]?.post?.requestBody);
}

function parameterSchema(path: string, name: string, location = 'query') {
  const param = paths[path]?.get?.parameters?.find(
    (param) => 'in' in param && param.in === location && param.name === name,
  );
  if (!param || !('schema' in param) || !param.schema) {
    throw new Error('Missing parameter ' + name + ' on ' + path);
  }
  return param.schema;
}

describe('local server OpenAPI contract', () => {
  it('publishes the supported query inputs before coercion', () => {
    const includeProviders = ajv.compile(parameterSchema('/api/results', 'includeProviders'));
    expect(includeProviders(true)).toBe(true);
    expect(includeProviders('true')).toBe(true);
    expect(includeProviders('1')).toBe(true);
    expect(includeProviders(0)).toBe(false);
    expect(parameterSchema('/api/results', 'type')).toMatchObject({
      enum: expect.arrayContaining(['eval', 'redteam']),
    });
    expect(parameterSchema('/api/user/email/status', 'validate')).toEqual({});
  });

  it('describes both table exports and the paginated response', () => {
    const path = '/api/eval/{id}/table';
    const ok = paths[path]?.get?.responses?.[200];
    expect(parameterSchema(path, 'limit')).toMatchObject({ default: 50, type: 'integer' });
    const format = ajv.compile(parameterSchema(path, 'format'));
    expect(format('csv')).toBe(true);
    expect(format('json')).toBe(true);
    expect(format('xml')).toBe(false);
    expect(mediaSchema(ok, 'text/csv')).toMatchObject({ type: 'string' });

    const validate = ajv.compile(mediaSchema(ok));
    const table = { head: { prompts: [], vars: [] }, body: [] };
    expect(validate(table)).toBe(true);
    expect(
      validate({
        table,
        totalCount: 0,
        filteredCount: 0,
        filteredMetrics: null,
        config: {},
        author: null,
        version: 4,
        id: 'eval-1',
      }),
    ).toBe(true);
    expect(validate({ table })).toBe(false);
  });

  it('documents binary media, nullable URLs and presigned redirects', () => {
    const filename = ajv.compile(
      parameterSchema('/api/media/{type}/{filename}', 'filename', 'path'),
    );
    expect(filename('ABCDEF123456.PNG')).toBe(true);
    expect(filename('A'.repeat(64))).toBe(true);
    expect(filename('A'.repeat(63))).toBe(false);
    expect(filename('file.png')).toBe(false);
    const bytes = paths['/api/media/{type}/{filename}']?.get?.responses?.[200];
    expect(mediaSchema(bytes, 'application/octet-stream')).toMatchObject({
      format: 'binary',
      type: 'string',
    });
    const info = ajv.compile(
      mediaSchema(paths['/api/media/info/{type}/{filename}']?.get?.responses?.[200]),
    );
    for (const url of ['https://storage.example/file.mp3', null]) {
      expect(info({ success: true, data: { key: 'audio/file.mp3', exists: true, url } })).toBe(
        true,
      );
    }
    expect(info({ success: true, data: { key: 'audio/file.mp3', exists: true, url: 42 } })).toBe(
      false,
    );
    expect(paths['/api/blobs/{hash}']?.get?.responses?.[302]).toMatchObject({
      headers: { Location: { schema: { type: 'string', format: 'uri' } } },
    });
    const library = mediaSchema(paths['/api/blobs/library']?.get?.responses?.[200]);
    expect(library.properties.data.properties.items.items.properties.hash).toMatchObject({
      type: 'string',
      pattern: '^[A-Fa-f0-9]{64}$',
    });
  });

  it('documents required job and provider inputs and the public telemetry events', () => {
    const job = ajv.compile(requestSchema('/api/eval/job'));
    const body = paths['/api/eval/job']?.post?.requestBody;
    const example = body && 'content' in body && body.content['application/json'].example;
    expect(example).toMatchObject({ providers: ['echo'], sharing: false });
    expect(job(example)).toBe(true);
    expect(EvalSchemas.CreateJob.Request.safeParse(example).success).toBe(true);
    const inputs = { prompts: ['Hello'], providers: ['echo'] };
    expect(job(inputs)).toBe(true);
    expect(job({ ...inputs, tests: 'tests.yaml' })).toBe(true);
    expect(job({ ...inputs, tests: { path: 'file://tests.js' } })).toBe(true);
    expect(job({ ...inputs, tests: {} })).toBe(false);
    expect(paths['/api/eval/job']?.post?.responses?.[500]).toBeDefined();
    expect(paths['/api/eval/job/{id}']?.get?.responses?.[500]).toBeDefined();
    expect(job({ prompts: ['Hello'] })).toBe(false);
    expect(job({ providers: ['echo'] })).toBe(false);
    const options = requestSchema('/api/providers/test').properties.providerOptions;
    expect(options.required).toContain('id');
    expect(options.properties).not.toHaveProperty('env');
    const telemetrySchema = requestSchema('/api/telemetry');
    expect(telemetrySchema.properties.packageVersion).toEqual({ type: 'string' });
    const telemetry = ajv.compile(telemetrySchema);
    for (const event of ['webui_api', 'redteam run']) {
      expect(telemetry({ event, properties: {} })).toBe(true);
    }
    expect(telemetry({ event: 'invalid', properties: {} })).toBe(false);
  });

  it('documents nonnegative numeric timeouts for model scans', () => {
    const scan = ajv.compile(requestSchema('/api/model-audit/scan'));
    expect(scan({ paths: ['weights.pt'], options: { timeout: 0 } })).toBe(true);
    expect(scan({ paths: ['weights.pt'], options: { timeout: 2.5 } })).toBe(true);
    expect(scan({ paths: ['weights.pt'], options: { timeout: -1 } })).toBe(false);
    expect(scan({ paths: ['weights.pt'], options: { timeout: '1' } })).toBe(false);
  });

  it.each([
    ['pdf', 'body', true],
    ['pdf', 'comment', false],
    ['docx', 'comment', true],
  ] as const)(
    'agrees with runtime preview validation for %s placement %s',
    (type, placement, valid) => {
      const request = {
        plugin: { id: 'aegis', config: {} },
        strategy: { id: 'basic', config: {} },
        config: { applicationDefinition: { purpose: 'test assistant' } },
        provider: {
          id: 'openai:chat:gpt-4.1',
          inputs: {
            document: {
              description: 'uploaded file',
              type,
              config: { injectionPlacements: [placement] },
            },
          },
        },
      };
      expect(TestCaseGenerationSchema.safeParse(request).success).toBe(valid);
      expect(ajv.validate(requestSchema('/api/redteam/generate-test'), request)).toBe(valid);
    },
  );

  it('documents empty success and explicit server errors', () => {
    expect(document.openapi).toBe('3.1.0');
    const added = paths['/api/eval/{id}/results']?.post?.responses?.[204];
    expect(added).toBeDefined();
    expect(added).not.toHaveProperty('content');
    expect(paths['/api/results/share']?.post?.responses).not.toHaveProperty('429');
    for (const operation of [
      paths['/api/eval/{id}/table']?.get,
      paths['/api/eval/{evalId}/results/{id}/rating']?.post,
      paths['/api/model-audit/scanners']?.get,
      paths['/api/model-audit/check-path']?.post,
      paths['/api/model-audit/scans']?.get,
      paths['/api/model-audit/scans/latest']?.get,
      paths['/api/model-audit/scans/{id}']?.get,
      paths['/api/model-audit/scans/{id}']?.delete,
      paths['/api/providers/test']?.post,
      paths['/api/blobs/{hash}']?.get,
      paths['/api/blobs']?.post,
      paths['/api/eval/{id}/traces']?.post,
    ]) {
      const validate = ajv.compile(mediaSchema(operation?.responses?.[500]));
      expect(validate({ error: 'unavailable' }), operation?.operationId).toBe(true);
      expect(validate({}), operation?.operationId).toBe(false);
    }
  });
});

it('documents bounded trace appends and eval-scoped blob uploads', () => {
  const target = '/api/eval/{id}/traces';
  const traces = requestSchema(target);
  expect(traces).toMatchObject({
    maxItems: 1000,
    items: { properties: { spans: { maxItems: 10000 } } },
  });
  expect(traces.description).toContain('20000 spans total');
  expect(traces.description).toContain('1000000 characters');
  expect(traces.items.properties.testCaseId.minLength).toBeUndefined();
  expect(traces.items.properties.spans.items.properties.name.minLength).toBeUndefined();
  expect(paths[target]?.post?.responses).toMatchObject({
    204: { description: 'Traces added' },
    409: { description: 'Trace ID already belongs to another evaluation' },
  });
  const blobs = '/api/blobs';
  const upload = requestSchema(blobs);
  expect(upload.required).toEqual(expect.arrayContaining(['data', 'mimeType', 'context']));
  expect(upload.properties.context.required).toContain('evalId');
  expect(upload.properties.data.maxLength).toBe(BLOB_MAX_BASE64_SIZE);
  expect('IMAGE/PNG').toMatch(new RegExp(upload.properties.mimeType.pattern));
  const responses = paths[blobs]?.post?.responses;
  expect('A'.repeat(64)).toMatch(
    new RegExp(mediaSchema(responses?.[200]).properties.ref.properties.hash.pattern),
  );
  expect(responses?.[413]).toMatchObject({ description: 'Blob exceeds maximum size' });
});
