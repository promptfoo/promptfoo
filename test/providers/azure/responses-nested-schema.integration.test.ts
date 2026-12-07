import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { expect, it, onTestFinished } from 'vitest';
import { evaluate } from '../../../src/index';
import { createResponseMessage } from '../../factories/literalFixtures';
import { createTempDir, mockProcessEnv, PROXY_ENV_KEYS, removeTempDir } from '../../util/utils';

it('sends the prompt-selected schema from disk for each Azure Responses evaluation row', async () => {
  onTestFinished(mockProcessEnv({}, { clearPrefixes: ['AZURE_', ...PROXY_ENV_KEYS] }));
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = (name: string) => 'file://' + join(dir, name + '.json');
  const fields = ['event_name', 'date', 'location'];
  const schema = {
    type: 'object',
    properties: Object.fromEntries(fields.map((key) => [key, { type: 'string' }])),
    required: fields,
    additionalProperties: false,
  };
  const nested = { type: 'json_schema', name: 'event_extraction', schema };
  const flat = {
    type: 'json_schema',
    name: 'city',
    schema: { ...schema, required: ['location'], properties: { location: { type: 'string' } } },
  };
  writeFileSync(join(dir, 'event.json'), JSON.stringify(schema));
  writeFileSync(
    join(dir, 'nested.json'),
    JSON.stringify({ ...nested, schema: file('{{ schema }}') }),
  );
  writeFileSync(join(dir, 'flat.json'), JSON.stringify(flat));

  const results = [
    '{"event_name":"Conference","date":"2025-01-15","location":"NYC"}',
    '{"location":"NYC"}',
  ];
  const requests: unknown[] = [];
  await using server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const output = createResponseMessage(results[requests.length]);
    requests.push({
      method: req.method,
      path: req.url,
      key: req.headers['api-key'],
      body: JSON.parse(body),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ output: [output] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const apiBaseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const raw = 'Extract event info from: Conference in NYC on Jan 15';
  const report = await evaluate(
    {
      providers: [
        {
          id: 'azure:responses:writer',
          config: { apiKey: 'test-key', apiBaseUrl, response_format: file('missing-provider') },
        },
      ],
      prompts: [{ raw, label: 'event', config: { response_format: file('{{ format }}') } }],
      tests: [{ vars: { format: 'nested', schema: 'event' } }, { vars: { format: 'flat' } }],
    },
    { cache: false, maxConcurrency: 1 },
  );

  expect(requests).toHaveLength(2);
  for (const [index, format] of [nested, flat].entries()) {
    expect(requests[index]).toMatchObject({
      method: 'POST',
      path: '/openai/v1/responses?api-version=preview',
      key: 'test-key',
      body: { model: 'writer', input: raw, text: { format: { ...format, strict: true } } },
    });
  }
  expect(report.results.map(({ response }) => response?.output)).toEqual(results);
});
