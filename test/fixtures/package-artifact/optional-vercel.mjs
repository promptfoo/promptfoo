import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const [format, state] = process.argv.slice(2);
const { loadApiProvider } =
  format === 'cjs' ? createRequire(import.meta.url)('promptfoo') : await import('promptfoo');
const echo = await loadApiProvider('echo');
assert.equal((await echo.callApi('hello')).output, 'hello');

globalThis.fetch = async () =>
  Response.json({
    content: [{ type: 'text', text: 'Hello' }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 3, text: 3, reasoning: 0 },
    },
    warnings: [],
  });

const provider = await loadApiProvider('vercel:fixture/model', {
  options: {
    config: { apiKey: 'fixture-key', baseUrl: 'https://gateway.example.test', maxRetries: 0 },
  },
});
const result = await provider.callApi('hi');
if (state === 'installed') {
  assert.equal(result.error, undefined);
  assert.equal(result.output, 'Hello');
} else {
  assert.match(
    result.error,
    state === 'missing' ? /ai is not installed/ : /ai 0\.0\.0 is not supported/,
  );
  assert.match(result.error, /npm install promptfoo "?ai@\^6\.0\.286/);
}
