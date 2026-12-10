import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProviders } from '../../src/providers';
import { readConfig } from '../../src/util/config/load';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/telemetry');

describe('Decision model comparison', () => {
  const send = mockHttp('SUBQ_');
  const example = path.resolve(
    __dirname,
    '../../examples/compare-decision-models/promptfooconfig.yaml',
  );
  const ticket = 'Can I exchange my shirt for a different size?';
  const context = { prompt: { raw: ticket, label: 'ticket' }, vars: {}, bustCache: true };

  beforeEach(() =>
    mockProcessEnv({
      SUBQ_API_KEY: 'subq-key',
      CLOUDFLARE_API_TOKEN: 'cloudflare-token',
      CLOUDFLARE_ACCOUNT_ID: 'account',
      SCALEDOWN_API_KEY: 'scaledown-key',
      OPENAI_API_KEY: 'unrelated-key',
      PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'false',
    }),
  );

  afterEach(() => {
    vi.resetAllMocks();
  });

  async function loadTargets() {
    const { providers } = await readConfig(example);
    return loadApiProviders(providers!);
  }

  it('sends each credential only to its vendor and normalizes four prediction formats', async () => {
    const cloudflare = { answers: { queue: { value: 'returns', complete: true, valid: true } } };
    const call = { name: 'route_ticket', arguments: JSON.stringify({ queue: 'returns' }) };
    send
      .mockResolvedValueOnce(Response.json({ answers: { queue: { choice: 'returns' } } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: cloudflare }))
      .mockResolvedValueOnce(Response.json(cloudflare))
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { tool_calls: [{ function: call }] } }] }),
      );

    for (const target of await loadTargets()) {
      const response = await target.callApi(ticket, context);
      expect(response.error).toBeUndefined();
      expect(response.output).toBe('returns');
    }
    const requests = send.mock.calls.map(([request]) => request);
    const workers = 'https://api.cloudflare.com/client/v4/accounts/account/ai/run/@cf/cloudflare';
    expect(
      requests.map(({ url, headers }) => [
        url,
        headers.get('authorization'),
        headers.get('x-api-key'),
      ]),
    ).toEqual([
      ['https://api.subq.ai/v1/systemone', 'Bearer subq-key', null],
      [`${workers}/clairic`, 'Bearer cloudflare-token', null],
      [`${workers}/clairic-flash`, 'Bearer cloudflare-token', null],
      ['https://api.scaledown.ai/v1/chat/completions', null, 'scaledown-key'],
    ]);
    const [subq, standard, flash, toolcall] = await Promise.all(
      requests.map((request) => request.json()),
    );
    expect(subq).toMatchObject({ state: ticket, questions: { queue: { type: 'choice' } } });
    for (const body of [standard, flash]) {
      expect(body).toMatchObject({
        state: ticket,
        fields: { queue: { type: 'enum', nullable: false } },
      });
    }
    expect(toolcall).toMatchObject({
      messages: [{ role: 'user', content: ticket }],
      tools: [{ function: { name: call.name } }],
    });
  });

  it('treats missing or malformed predictions as errors', async () => {
    const invalid = { answers: { queue: { value: 'returns', valid: false } } };
    const call = { name: 'route_ticket', arguments: 'invalid JSON' };
    for (const payload of [
      {},
      { result: invalid },
      invalid,
      { choices: [{ message: { tool_calls: [{ function: call }] } }] },
    ]) {
      send.mockResolvedValueOnce(Response.json(payload));
    }
    for (const target of await loadTargets()) {
      expect((await target.callApi(ticket, context)).error).toBeTruthy();
    }
    expect(send).toHaveBeenCalledTimes(4);
  });
});
