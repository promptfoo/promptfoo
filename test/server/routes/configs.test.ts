import * as fs from 'node:fs/promises';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../../src/database/index';
import { configsTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import {
  CreateConfigResponseSchema,
  GetConfigResponseSchema,
  ListConfigsByTypeResponseSchema,
  ListConfigsResponseSchema,
} from '../../../src/types/api/configs';

vi.mock('node:fs/promises', { spy: true });

describe('configs routes', () => {
  let app: ReturnType<typeof createApp>;
  const testConfigIds = new Set<string>();

  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(() => {
    app = createApp();
  });

  afterEach(async () => {
    const db = await getDb();
    for (const id of testConfigIds) {
      try {
        await db.delete(configsTable).where(eq(configsTable.id, id));
      } catch {
        // Ignore cleanup errors
      }
    }
    testConfigIds.clear();
  });

  describe('GET /api/configs/eval/default/draft', () => {
    const endpoint = '/api/configs/eval/default/draft';

    async function mockDefaultFiles(files: Record<string, string>) {
      const { readFile } = await vi.importActual<typeof fs>('node:fs/promises');
      return vi.mocked(fs.readFile).mockImplementation(async (file, options) => {
        if (typeof file === 'string' && /^promptfooconfig\.ya?ml$/.test(path.basename(file))) {
          const content = files[path.basename(file)];
          if (content === undefined) {
            throw Object.assign(new Error('Missing fixture'), { code: 'ENOENT' });
          }
          return content;
        }
        return readFile(file, options);
      });
    }

    afterEach(() => {
      vi.mocked(fs.readFile).mockReset();
    });

    it('prefers YAML and keeps the per-prompt echo example intact', async () => {
      const content = await fs.readFile(
        'examples/config-tests-per-prompt/promptfooconfig.yaml',
        'utf8',
      );
      await mockDefaultFiles({
        'promptfooconfig.yaml': content,
        'promptfooconfig.yml': 'description: Other',
      });
      const res = await request(app).get(endpoint).expect(200).expect('Cache-Control', 'no-store');
      expect(res.body.config.providers).toEqual(['echo']);
      expect(res.body.config.prompts).toHaveLength(3);
      expect(res.body.config.tests).toHaveLength(7);
    });

    it('keeps direct credential references and custom gateway endpoints', async () => {
      const provider = {
        id: 'openai:gpt-4o-mini',
        config: { apiKey: '{{ env.OPENAI_API_KEY }}', apiBaseUrl: '{{ env.GATEWAY_URL }}' },
        env: { GATEWAY_URL: 'http://localhost:9000/v1' },
      };
      const config = { providers: [provider], env: { OPENAI_API_BASE_URL: 'http://localhost' } };
      await mockDefaultFiles({ 'promptfooconfig.yml': JSON.stringify(config) });
      await request(app).get(endpoint).expect(200, { config });
    });

    it('returns a null draft when both files are absent', async () => {
      await mockDefaultFiles({});
      await request(app).get(endpoint).expect(200, { config: null });
    });

    it.each([
      'providers: [malformed-canary',
      'env: {GATEWAY_URL: "http://localhost:9000/v1"}',
      'providers: [{id: openai, config: {apiKey: canary}}]',
      'providers: [{id: http, config: {auth: {type: api_key, value: canary}}}]',
      'providers: [{id: http, config: {request: "Authorization: canary"}}]',
      'providers: [{id: browser, config: {cookies: [{value: canary}]}}]',
      'providers: [{id: openai, config: {apiBaseUrl: "https://host/?key=canary"}}]',
      'defaultTest: {provider: {id: openai, config: {apiKey: canary}}}',
      'tests: [{vars: {API_KEY: canary}}]',
      'tests: [{vars: {link: "https://user:canary@example.org/"}}]',
      `providers: [{id: http, config: {headers: {Authorization: 'Bearer {{ access }}'}}}]
defaultTest: {vars: {access: canary}}`,
      `providers: [{id: openai, config: {apiKey: '{{ env.API_KEY }}'}}]
env: {API_KEY: '{{ env.SOURCE }}', SOURCE: canary}`,
    ])(
      'requires manual upload without returning sensitive or unsupported content',
      async (content) => {
        await mockDefaultFiles({ 'promptfooconfig.yaml': content });
        await request(app).get(endpoint).expect(200, { config: null, uploadRequired: true });
      },
    );

    it.each([
      ['Host', 'external.example'],
      ['Origin', 'https://external.example'],
      ['X-Forwarded-For', '192.0.2.1'],
      ['Sec-Fetch-Site', 'cross-site'],
    ])('refuses external requests via %s before opening a file', async (header, value) => {
      await mockDefaultFiles({});
      await request(app).get(endpoint).set(header, value).expect(403);
      expect(fs.readFile).not.toHaveBeenCalledWith(
        expect.stringContaining('promptfooconfig'),
        'utf8',
      );
    });
  });

  describe('POST /api/configs', () => {
    it('should create a config and return id and createdAt', async () => {
      const res = await request(app)
        .post('/api/configs')
        .send({
          name: 'test-config',
          type: 'eval',
          config: { prompts: ['hello'] },
        });

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('id');
      expect(res.body).toHaveProperty('createdAt');
      testConfigIds.add(res.body.id);

      const parsed = CreateConfigResponseSchema.safeParse(res.body);
      expect(parsed.success).toBe(true);
    });

    it.each([
      ['missing name', { type: 'eval', config: {} }],
      ['missing type', { name: 'test-config', config: {} }],
      ['empty name', { name: '', type: 'eval', config: {} }],
      ['missing config', { name: 'test-config', type: 'eval' }],
      ['null config', { name: 'test-config', type: 'eval', config: null }],
    ])('should return 400 for %s', async (_label, body) => {
      const res = await request(app).post('/api/configs').send(body);

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error');
    });
  });

  describe('GET /api/configs', () => {
    it('should return all configs with valid response schema', async () => {
      const createRes = await request(app)
        .post('/api/configs')
        .send({
          name: 'list-test',
          type: 'eval',
          config: { foo: 'bar' },
        });
      testConfigIds.add(createRes.body.id);

      const res = await request(app).get('/api/configs');

      expect(res.status).toBe(200);
      expect(res.body.configs.length).toBeGreaterThanOrEqual(1);

      const parsed = ListConfigsResponseSchema.safeParse(res.body);
      expect(parsed.success).toBe(true);
    });

    it('should filter configs by type query parameter', async () => {
      const createRes = await request(app).post('/api/configs').send({
        name: 'filter-test',
        type: 'redteam',
        config: {},
      });
      testConfigIds.add(createRes.body.id);

      const res = await request(app).get('/api/configs?type=redteam');

      expect(res.status).toBe(200);
      expect(res.body.configs.length).toBeGreaterThanOrEqual(1);
      for (const config of res.body.configs) {
        expect(config.type).toBe('redteam');
      }
    });

    it('should return 400 for empty type query parameter', async () => {
      const res = await request(app).get('/api/configs?type=');

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error');
    });
  });

  describe('GET /api/configs/:type', () => {
    it('should return configs filtered by type with valid response schema', async () => {
      const createRes = await request(app)
        .post('/api/configs')
        .send({
          name: 'type-filter-test',
          type: 'eval',
          config: { hello: 'world' },
        });
      testConfigIds.add(createRes.body.id);

      const res = await request(app).get('/api/configs/eval');

      expect(res.status).toBe(200);
      expect(res.body.configs.length).toBeGreaterThanOrEqual(1);

      const parsed = ListConfigsByTypeResponseSchema.safeParse(res.body);
      expect(parsed.success).toBe(true);
    });

    it('should return empty array for unknown type', async () => {
      const res = await request(app).get('/api/configs/nonexistent-type-xyz');

      expect(res.status).toBe(200);
      expect(res.body.configs).toEqual([]);
    });
  });

  describe('GET /api/configs/:type/:id', () => {
    it('should return a specific config with valid response schema', async () => {
      const createRes = await request(app)
        .post('/api/configs')
        .send({
          name: 'get-test',
          type: 'eval',
          config: { key: 'value' },
        });
      const configId = createRes.body.id;
      testConfigIds.add(configId);

      const res = await request(app).get(`/api/configs/eval/${configId}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(configId);
      expect(res.body.name).toBe('get-test');
      expect(res.body.type).toBe('eval');
      expect(res.body.config).toEqual({ key: 'value' });

      const parsed = GetConfigResponseSchema.safeParse(res.body);
      expect(parsed.success).toBe(true);
    });

    it('should return 404 for non-existent config', async () => {
      const res = await request(app).get('/api/configs/eval/non-existent-id');

      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('error', 'Config not found');
    });
  });
});
