import { dereference } from '@apidevtools/json-schema-ref-parser';
import Ajv2020 from 'ajv/dist/2020';
import express, { type Request, type Router } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { globalLogCallback, setLogCallback } from '../../../src/logger';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import {
  createServerOpenApiDocument,
  createServerOpenApiRegistry,
} from '../../../src/openapi/server';
import { createApp } from '../../../src/server/server';
import telemetry from '../../../src/telemetry';
import { setupTestServer } from '../../util/testServer';

vi.mock('../../../src/util/modelAuditInstall', () => ({
  checkModelAuditInstalled: async () => ({ installed: false, version: null }),
}));
vi.mock('../../../src/util/apiHealth', () => ({
  checkRemoteHealth: async () => ({ status: 'OK', message: 'healthy' }),
}));
vi.mock('../../../src/updates', () => ({ getLatestVersion: async () => '1.0.0' }));

// Count route methods across nested routers, excluding the UI fallback.
function countRoutes(router: Router): number {
  let count = 0;
  for (const { route, handle } of router.stack) {
    if (route && route.path !== '/*splat') {
      count += new Set(route.stack.map((handler) => handler.method)).size;
    } else if ('stack' in handle) {
      count += countRoutes(handle as Router);
    }
  }
  return count;
}

type SmokeCase = [
  method: 'get' | 'post' | 'patch' | 'delete' | 'put',
  template: string,
  status: number,
  request?: { path?: string; body?: object },
];

const smokeCases: SmokeCase[] = [
  ['get', '/api/openapi.json', 200],
  ['get', '/health', 200],
  ['get', '/api/remote-health', 200],
  ['get', '/api/results', 200],
  ['get', '/api/results/{id}', 404, { path: '/api/results/missing-eval' }],
  ['get', '/api/prompts', 200],
  ['get', '/api/history', 200],
  ['get', '/api/prompts/{sha256hash}', 400, { path: '/api/prompts/not-a-sha' }],
  ['get', '/api/datasets', 200],
  ['get', '/api/results/share/check-domain', 400],
  ['post', '/api/results/share', 400, { body: {} }],
  ['post', '/api/dataset/generate', 400, { body: { prompts: [] } }],
  ['post', '/api/telemetry', 400, { body: {} }],
  ['get', '/api/configs', 200],
  ['post', '/api/configs', 400, { body: {} }],
  ['get', '/api/configs/{type}', 200, { path: '/api/configs/eval' }],
  ['get', '/api/configs/{type}/{id}', 404, { path: '/api/configs/eval/missing-config' }],
  ['post', '/api/eval/job', 400, { body: { prompts: 'not-an-array' } }],
  [
    'get',
    '/api/eval/job/{id}',
    404,
    { path: '/api/eval/job/00000000-0000-4000-8000-000000000000' },
  ],
  [
    'patch',
    '/api/eval/{id}',
    404,
    { path: '/api/eval/eval-1', body: { config: { description: 'Updated' } } },
  ],
  ['delete', '/api/eval/{id}', 404, { path: '/api/eval/eval-1' }],
  [
    'patch',
    '/api/eval/{id}/author',
    400,
    { path: '/api/eval/eval-1/author', body: { author: 'not-an-email' } },
  ],
  ['get', '/api/eval/{id}/table', 400, { path: '/api/eval/eval-1/table?limit=abc' }],
  ['get', '/api/eval/{id}/metadata-keys', 400, { path: '/api/eval/ab/metadata-keys' }],
  ['get', '/api/eval/{id}/metadata-values', 400, { path: '/api/eval/eval-1/metadata-values' }],
  ['post', '/api/eval/{id}/results', 400, { path: '/api/eval/eval-1/results', body: {} }],
  ['post', '/api/eval/replay', 400, { body: {} }],
  [
    'post',
    '/api/eval/{evalId}/results/{id}/rating',
    400,
    { path: '/api/eval/eval-1/results/result-1/rating', body: {} },
  ],
  ['post', '/api/eval', 400, { body: {} }],
  ['delete', '/api/eval', 400, { body: { ids: [] } }],
  [
    'post',
    '/api/eval/{id}/copy',
    400,
    { path: '/api/eval/eval-1/copy', body: { description: 123 } },
  ],
  ['get', '/api/media/stats', 200],
  [
    'get',
    '/api/media/info/{type}/{filename}',
    404,
    { path: '/api/media/info/audio/abcdef123456.mp3' },
  ],
  ['get', '/api/media/{type}/{filename}', 404, { path: '/api/media/audio/abcdef123456.mp3' }],
  ['get', '/api/model-audit/check-installed', 200],
  ['get', '/api/model-audit/scanners', 400],
  ['post', '/api/model-audit/check-path', 400, { body: {} }],
  ['post', '/api/model-audit/scan', 400, { body: {} }],
  ['get', '/api/model-audit/scans', 200],
  ['get', '/api/model-audit/scans/latest', 404],
  ['get', '/api/model-audit/scans/{id}', 404, { path: '/api/model-audit/scans/scan-1' }],
  ['delete', '/api/model-audit/scans/{id}', 404, { path: '/api/model-audit/scans/scan-1' }],
  ['get', '/api/providers/config-status', 200],
  ['post', '/api/providers/test', 400, { body: {} }],
  ['post', '/api/providers/discover', 400, { body: {} }],
  ['post', '/api/providers/http-generator', 400, { body: {} }],
  ['post', '/api/providers/test-request-transform', 400, { body: {} }],
  ['post', '/api/providers/test-response-transform', 400, { body: {} }],
  ['post', '/api/providers/test-session', 400, { body: {} }],
  [
    'post',
    '/api/redteam/generate-test',
    400,
    {
      body: {
        plugin: {
          id: 'agentic:unauthorized-sharing',
          config: { mode: 'indirect', legitimateTask: 'Share one build.' },
        },
        strategy: { id: 'jailbreak', config: {} },
        config: { applicationDefinition: { purpose: 'Share builds' } },
      },
    },
  ],
  ['post', '/api/redteam/run', 400, { body: {} }],
  ['post', '/api/redteam/cancel', 400],
  ['post', '/api/redteam/{taskId}', 400, { path: '/api/redteam/task-1', body: [] }],
  ['get', '/api/redteam/status', 200],
  ['get', '/api/traces/evaluation/{evaluationId}', 200, { path: '/api/traces/evaluation/eval-1' }],
  ['get', '/api/traces/{traceId}', 404, { path: '/api/traces/trace-1' }],
  ['get', '/api/user/email', 200],
  ['post', '/api/user/email', 400, { body: {} }],
  ['get', '/api/user/id', 200],
  ['put', '/api/user/email/clear', 200],
  ['get', '/api/user/email/status', 200],
  ['post', '/api/user/login', 400, { body: {} }],
  ['post', '/api/user/logout', 200],
  ['get', '/api/user/cloud-config', 200],
  ['get', '/api/version', 200],
  ['get', '/api/blobs/library', 400, { path: '/api/blobs/library?limit=abc' }],
  ['get', '/api/blobs/library/evals', 400, { path: '/api/blobs/library/evals?limit=abc' }],
  ['get', '/api/blobs/{hash}', 400, { path: '/api/blobs/not-a-hash' }],
];

const document = createServerOpenApiDocument();
await dereference(document);

describe('documented server routes', { concurrent: false }, () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const app = createApp();
  // Observe the Express route that actually handles each serial request, including its mount prefix.
  let handled: Request;
  const api = setupTestServer(
    () =>
      express().use((req, _res, next) => {
        handled = req;
        next();
      }, app),
    runDbMigrations,
  );

  it('documents and exercises each mounted route exactly once', () => {
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'] as const;
    const keys = Object.entries(document.paths ?? {})
      .flatMap(([template, item]) =>
        methods.filter((method) => item[method]).map((method) => method + ' ' + template),
      )
      .sort();
    const registered = createServerOpenApiRegistry()
      .definitions.filter((entry) => entry.type === 'route')
      .map(({ route }) => route.method.toLowerCase() + ' ' + route.path)
      .sort();
    expect(registered).toEqual(keys);
    expect(countRoutes(app.router)).toBe(keys.length);
    expect(smokeCases.map(([method, template]) => method + ' ' + template).sort()).toEqual(keys);
  });

  it.each(smokeCases)('%s %s', async (method, template, status, request) => {
    const response = await api[method](request?.path ?? template)
      .send(request?.body)
      .expect(status)
      .expect('Content-Type', /application\/json/);

    if (template === '/api/openapi.json') {
      expect(response.body).toEqual({ ...createServerOpenApiDocument(), servers: [{ url: '/' }] });
    }
    const route = handled.baseUrl + handled.route.path;
    expect(route.replace(/\/$/, '').replace(/:(\w+)/g, '{$1}')).toBe(template);
    const responses = document.paths?.[template]?.[method]?.responses ?? {};
    for (const [code, doc] of Object.entries(responses)) {
      expect(doc, code).toHaveProperty('description', expect.any(String));
      if (Number(code) >= 400) {
        expect(doc).not.toHaveProperty('description', 'Successful response');
      }
      if ('content' in doc) {
        for (const [type, media] of Object.entries(doc.content ?? {})) {
          expect(media, code + ' ' + type).toHaveProperty('schema', expect.anything());
        }
      }
    }
    const doc = responses[status];
    const schema = doc && 'content' in doc && doc.content?.['application/json']?.schema;
    if (!schema) {
      throw new Error('Missing documented JSON response for status ' + status);
    }
    expect(ajv.validate(schema, response.body), ajv.errorsText()).toBe(true);
  });

  it('deletes only the selected evaluation', async () => {
    const keep = await Eval.create({}, [], { id: 'eval-keep' });
    const remove = await Eval.create({}, [], { id: 'eval-remove' });
    await api.delete('/api/eval/' + remove.id).expect(200);
    expect(await Eval.findById(remove.id)).toBeUndefined();
    expect(await Eval.findById(keep.id)).toBeDefined();
    await keep.delete();
  });

  it('rejects comparison exports across datasets', async () => {
    const base = await Eval.create({}, []);
    const comparison = await Eval.create({ tests: [{ vars: { input: 'another dataset' } }] }, []);
    try {
      const response = await api
        .get('/api/eval/' + base.id + '/table')
        .query({ comparisonEvalIds: comparison.id, format: 'csv' })
        .expect(400)
        .expect('Content-Type', /application\/json/);
      expect(response.body).toEqual({ error: 'Comparison evals must use the same dataset' });
      const doc = document.paths?.['/api/eval/{id}/table']?.get?.responses?.[400];
      const schema = doc && 'content' in doc && doc.content?.['application/json']?.schema;
      if (!schema) {
        throw new Error('Missing documented response for incompatible datasets');
      }
      expect(ajv.validate(schema, response.body), ajv.errorsText()).toBe(true);
    } finally {
      await comparison.delete();
      await base.delete();
    }
  });

  it('handles malformed JSON before route dispatch and keeps the app healthy', async () => {
    const canary = 'malformed-request-body-canary';
    const environment = app.get('env');
    const previousLogCallback = globalLogCallback;
    const messages: string[] = [];
    setLogCallback((message) => messages.push(message));
    app.set('env', 'production');
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    try {
      await api.post('/api/telemetry').send({ event: 'webui_api', properties: {} }).expect(200);
      expect(record).toHaveBeenCalledOnce();
      record.mockClear();
      const response = await api
        .post('/api/telemetry')
        .type('json')
        .send(`{"payloadNote":"${canary}","padding":"${'x'.repeat(512)}","broken":}`);
      expect(response.status).toBe(400);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.body).toEqual({ error: 'Bad Request' });
      expect(response.text).not.toContain(canary);
      expect(record).not.toHaveBeenCalled();
      await api.get('/health').expect(200);
      expect(messages.join('\n')).toContain('SyntaxError');
      expect(messages.join('\n')).not.toContain(canary);
    } finally {
      record.mockRestore();
      app.set('env', environment);
      setLogCallback(previousLogCallback);
    }
  });
});
