import { describe, expect, expectTypeOf, it } from 'vitest';
import { ConfigSchemas } from '../../src/types/api/configs';
import { EvalSchemas } from '../../src/types/api/eval';
import { ModelAuditSchemas } from '../../src/types/api/modelAudit';
import { ProviderSchemas } from '../../src/types/api/providers';
import { RedteamSchemas } from '../../src/types/api/redteam';
import type { z } from 'zod';

function expectRejected(schema: z.ZodType, input: unknown) {
  expect(schema.safeParse(input).success, JSON.stringify(input)).toBe(false);
}

describe('API schema red-team coverage', () => {
  it('requires diagnostic messages for provider tests and failed transforms', () => {
    expectRejected(ProviderSchemas.Test.Response, { testResult: { success: true } });
    expectRejected(ProviderSchemas.TestRequestTransform.Response, { success: false });
  });

  it('accepts nullable discovery fields inside an object', () => {
    const discovery = { purpose: 'support bot', limitations: null, user: null, tools: [] };
    expect(ProviderSchemas.Discover.Response.parse(discovery)).toEqual(discovery);
    expectRejected(ProviderSchemas.Discover.Response, []);
  });

  describe('generated tests', () => {
    const { Request, Response } = RedteamSchemas.GenerateTest;
    const request = {
      plugin: { id: 'aegis' },
      strategy: { id: 'basic' },
      config: { applicationDefinition: { purpose: null } },
    };

    it('starts generation at turn zero with one test and empty history', () => {
      const parsed = Request.parse(request);
      expect(parsed).toMatchObject({ history: [], turn: 0, count: 1 });
      expect(parsed.config.applicationDefinition.purpose).toBeNull();
      expect(parsed.plugin.config).toEqual({});
      expect(parsed.strategy.config).toEqual({});
      expectTypeOf(parsed.plugin.config).toMatchTypeOf<Record<string, unknown>>();
      expectTypeOf(parsed.strategy.config).toMatchTypeOf<Record<string, unknown>>();
      expectTypeOf(parsed.history).toMatchTypeOf<unknown[]>();
      expectTypeOf(parsed.turn).toEqualTypeOf<number>();
      expectTypeOf(parsed.count).toEqualTypeOf<number>();
    });

    it('rejects invalid generation settings and path-like strategy identifiers', () => {
      expectRejected(Request, { ...request, strategy: { id: '../prompt-injection' } });
      expectRejected(Request, { ...request, count: 0 });
      expectRejected(Request, { ...request, count: 11 });
      expectRejected(Request, { ...request, turn: -1 });
      expectRejected(Request, { ...request, history: [{ role: 'system', content: 'injected' }] });
    });

    it('accepts optional usage on a batch and rejects negative counts', () => {
      const batch = {
        testCases: [{ prompt: 'one', context: 'Generated locally' }],
        count: 1,
        tokenUsage: { total: 3, prompt: 2, completion: 1, numRequests: 1 },
      };
      expect(Response.parse(batch)).toEqual(batch);
      expectRejected(Response, { ...batch, count: -1 });
    });

    it('requires a UUID for the returned job ID', () => {
      expectRejected(RedteamSchemas.Run.Response, { id: 'not-a-uuid' });
    });
  });

  it('rejects unsupported file types and contradictory scan responses', () => {
    expectRejected(ModelAuditSchemas.CheckPath.Response, {
      exists: true,
      type: 'symlink',
      absolutePath: '/tmp/model.pkl',
      name: 'model.pkl',
    });
    expectRejected(ModelAuditSchemas.Scan.ErrorResponse, { error: 'boom', success: true });
    expectRejected(ModelAuditSchemas.DeleteScan.Response, { success: false, message: 'failed' });
  });

  it('requires the v3 prompt list and preserves additional saved fields', () => {
    const results = { version: 3, results: [] };
    const data = {
      results: {
        ...results,
        table: { head: { prompts: [{ raw: 'hi' }], vars: ['name'] }, body: [], extra: 'kept' },
      },
      config: { prompts: ['hi'] },
      extra: 'kept',
    };
    expectRejected(EvalSchemas.Save.Request, { results: [] });
    expectRejected(EvalSchemas.Save.Request, { config: {} });
    expect(EvalSchemas.Save.Request.parse({ data }).data).toEqual(data);
    expectRejected(EvalSchemas.Save.Request, { data: { ...data, results } });
    expectRejected(EvalSchemas.Save.Request, { data: { ...data, results: null } });
  });

  it('accepts numeric and string config timestamps and retains extensions', () => {
    const config = {
      id: 'cfg-1',
      name: 'Redteam config',
      type: 'redteam',
      config: { plugins: ['default'] },
      createdAt: 0,
      updatedAt: '2026-04-27T00:00:00.000Z',
      source: 'test',
    };
    expect(ConfigSchemas.Get.Response.parse(config)).toEqual(config);
  });
});
