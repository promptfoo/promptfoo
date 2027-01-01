import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadApiProviders } from '../../src/providers';
import { readConfig } from '../../src/util/config/load';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/telemetry');
const send = mockHttp('SUBQ_');
beforeEach(() =>
  mockProcessEnv({
    SUBQ_API_KEY: 'subq',
    CLOUDFLARE_API_TOKEN: 'cf',
    CLOUDFLARE_ACCOUNT_ID: 'account',
    SCALEDOWN_API_KEY: 'scaledown',
    OPENAI_API_KEY: 'unrelated',
    PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'false',
  }),
);
afterEach(() => {
  vi.resetAllMocks();
});

it('routes tickets through four direct APIs and rejects malformed predictions', async () => {
  const file = path.join(__dirname, '../../examples/compare-decision-models/promptfooconfig.yaml');
  const { providers } = await readConfig(file);
  const targets = await loadApiProviders(providers!);
  const ticket = 'Can I exchange my shirt?';
  const context = { prompt: { raw: ticket, label: 'ticket' }, vars: {}, bustCache: true };
  const clairic = (valid: boolean) => ({ answers: { queue: { value: 'returns', valid } } });
  const tool = (args: string) => {
    const call = { function: { name: 'route_ticket', arguments: args } };
    return { choices: [{ message: { tool_calls: [call] } }] };
  };
  const field = { state: ticket, fields: { queue: { type: 'enum', nullable: false } } };
  const responses = [
    [
      { answers: { queue: { choice: 'returns' } } },
      {},
      { state: ticket, questions: { queue: { type: 'choice' } } },
    ],
    [{ result: clairic(true) }, { result: clairic(false) }, field],
    [clairic(true), clairic(false), field],
    [
      tool('{"queue":"returns"}'),
      tool('invalid'),
      { messages: [{ content: ticket }], tools: [{ function: { name: 'route_ticket' } }] },
    ],
  ];
  const requests = [];
  for (const [index, target] of targets.entries()) {
    const [valid, invalid, expectedBody] = responses[index];
    send.mockResolvedValueOnce(Response.json(valid)).mockResolvedValueOnce(Response.json(invalid));
    expect((await target.callApi(ticket, context)).output).toBe('returns');
    const [request] = send.mock.lastCall!;
    expect(await request.json()).toMatchObject(expectedBody);
    requests.push([
      request.url,
      request.headers.get('authorization'),
      request.headers.get('x-api-key'),
    ]);
    expect((await target.callApi(ticket, context)).error).toBeTruthy();
  }
  expect(send).toHaveBeenCalledTimes(8);
  const workers = 'https://api.cloudflare.com/client/v4/accounts/account/ai/run/@cf/cloudflare';
  expect(requests).toEqual([
    ['https://api.subq.ai/v1/systemone', 'Bearer subq', null],
    [`${workers}/clairic`, 'Bearer cf', null],
    [`${workers}/clairic-flash`, 'Bearer cf', null],
    ['https://api.scaledown.ai/v1/chat/completions', null, 'scaledown'],
  ]);
});
