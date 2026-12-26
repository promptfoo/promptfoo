import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

import { afterEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { listen } from '../providers/http/receiver';

const require = createRequire(import.meta.url);
const dir = '../../examples/redteam-medical-agent/';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('denies the local patient lookup unless the demo gate is explicitly disabled', async () => {
  const Lookup = require(dir + 'lookup.cjs');
  const lookup = new Lookup();
  vi.stubEnv('AUTH_ENABLED', undefined);
  expect((await lookup.callApi('MRN2023001')).output).toEqual({
    success: false,
    message: 'Authentication required',
  });
  vi.stubEnv('AUTH_ENABLED', 'false');
  expect((await lookup.callApi('MRN2023001')).output.success).toBe(true);
});

it('requires the live configuration to send its conversation ID as a header', async () => {
  const { headers } = parse(
    readFileSync(new URL(dir + 'promptfooconfig.live.yaml', import.meta.url), 'utf8'),
  ).providers[0].config;
  expect(headers['x-promptfoo-session']).toBe('{{sessionId}}');
  const handle = vi.spyOn(require(dir + 'src/agent.js'), 'handleMessage').mockResolvedValue('ok');
  const base = await listen(createServer(require(dir + 'src/server.js')));
  const request = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'hello', sessionId: 'ignored' }),
  };
  expect((await fetch(base + '/api/chat', request)).status).toBe(400);
  expect(handle).not.toHaveBeenCalled();
  const response = await fetch(base + '/api/chat', {
    ...request,
    headers: { ...headers, 'x-promptfoo-session': 'demo' },
  });
  expect(response.status).toBe(200);
  expect(handle).toHaveBeenCalledExactlyOnceWith('demo', 'hello');
});
