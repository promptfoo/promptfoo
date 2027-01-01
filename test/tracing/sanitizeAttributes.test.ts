import { expect, it } from 'vitest';
import { sanitizeTraceAttributes } from '../../src/tracing/sanitizeAttributes';

it('preserves current and historical token metrics and redacts normalized credential names', () => {
  const metrics = {
    'gen_ai.usage.reasoning.output_tokens': 3,
    'gen_ai.usage.cache_read.input_tokens': 4,
    'gen_ai.usage.cache_creation.input_tokens': 5,
    'gen_ai.usage.total_tokens': 12,
    'promptfoo.usage.total_tokens': 12,
    'promptfoo.usage.cached_response_tokens': 6,
    'promptfoo.usage.accepted_prediction_tokens': 7,
    'promptfoo.usage.rejected_prediction_tokens': 8,
    'llm.usage.prompt_tokens': 9,
    'llm.usage.completion_tokens': 10,
    'llm.usage.total_tokens': 19,
  };
  expect(
    sanitizeTraceAttributes(
      {
        ...metrics,
        'X-API-Key': 'sample',
        'client.secret': 'private',
        'login.pass_word': 'private',
        'pass.phrase': 'private',
        nested: { access_token: 'sample' },
        customer_email: 'test@example.com',
      },
      { redactAttributes: ['email'] },
    ),
  ).toEqual({
    ...metrics,
    'X-API-Key': '<redacted>',
    'client.secret': '<redacted>',
    'login.pass_word': '<redacted>',
    'pass.phrase': '<redacted>',
    nested: { access_token: '<redacted>' },
    customer_email: '[REDACTED]',
  });
});

it('applies explicit redactions with generic sanitization off and honors the truncation override', () => {
  const full = 'x'.repeat(401);
  const attributes = {
    authorization: 'visible',
    private_field: 'sample',
    'gen_ai.tool.call.arguments': full,
    nested: { customer_email: 'test@example.com', full_input: full },
  };
  const options = { redactAttributes: ['private', 'email'], sanitizeSensitiveAttributes: false };
  const expected = (text: string) => ({
    authorization: 'visible',
    private_field: '[REDACTED]',
    'gen_ai.tool.call.arguments': text,
    nested: { customer_email: '[REDACTED]', full_input: text },
  });
  expect(sanitizeTraceAttributes(attributes, options)).toEqual(expected('x'.repeat(400) + '…'));
  expect(sanitizeTraceAttributes(attributes, { ...options, truncateValues: false })).toEqual(
    expected(full),
  );
});

it('keeps finite application and provider token counters readable', () => {
  const counts = {
    'prompt.tokens': 150,
    'response.tokens': 85,
    'completion.tokens': 85,
    'gen_ai.usage.input_tokens': 150,
    'gen_ai.usage.output_tokens': 85,
    'llm.token_count.prompt': 150,
    'llm.token_count.completion': 85,
    'llm.token_count.total': 235,
    'llm.token_count.prompt_details.cache_read': 20,
    'llm.token_count.prompt_details.cache_write': 10,
    'llm.token_count.completion_details.reasoning': 30,
    'ai.usage.promptTokens': 150,
    'ai.usage.completionTokens': 85,
    'ai.usage.inputTokens': 150,
    'ai.usage.outputTokens': 85,
    'ai.usage.totalTokens': 235,
    'ai.usage.cachedInputTokens': 0,
  };
  expect(sanitizeTraceAttributes(counts)).toEqual(counts);
});

it.each([
  'authorization.tokens',
  'api_key.token_count',
  'secret.tokens',
  'llm.token_count.api_key',
  'gen_ai.usage.password_tokens',
  'access_tokens',
  'sessionTokens',
  'promptTokenCount',
  'LLMTokenCount',
  'session.tokens',
  'auth.token_count',
  'gen_ai.usage.access_tokens',
  'llm.usage.session_tokens',
  'llm.token_count.refresh_token',
  'promptfoo.usage.bearer_tokens',
  'llm.token_count.pin_token',
  'gen_ai.usage.mfa_tokens',
  'llm.usage.verification_tokens',
])('redacts numeric credentials under unlisted key %s', (key) => {
  expect(sanitizeTraceAttributes({ [key]: 123456, 'prompt.tokens': 150 })).toEqual({
    [key]: '<redacted>',
    'prompt.tokens': 150,
  });
});

it.each([
  ['session.tokens', 'sk-live-1234567890'],
  ['auth.token_count', ['sk-a', 'sk-b']],
  ['refresh_token', 'rt-1234567890'],
  ['gen_ai.usage.input_tokens', '150'],
  ['llm.token_count.prompt', 'sk-live-1234567890'],
  ['ai.usage.promptTokens', Number.NaN],
  ['response.tokens', Infinity],
] as const)('redacts non-counter values for %s', (key, value) => {
  expect(sanitizeTraceAttributes({ [key]: value })).toEqual({ [key]: '<redacted>' });
});

it('lets explicit redactions override token counters', () => {
  expect(
    sanitizeTraceAttributes(
      { 'prompt.tokens': 150, 'gen_ai.usage.input_tokens': 150 },
      { redactAttributes: ['tokens'] },
    ),
  ).toEqual({ 'prompt.tokens': '[REDACTED]', 'gen_ai.usage.input_tokens': '[REDACTED]' });
});

it('masks URL credentials before truncating span attributes and preserves safe values', () => {
  const query = 'token=private&region=us';
  const safeQuery = 'token=%5BREDACTED%5D&region=us';
  const url = 'https://user:pass@example.org/path?' + query;
  const safeUrl = 'https://***:***@example.org/path?' + safeQuery;
  expect(
    sanitizeTraceAttributes({
      'url.full': url,
      'url.query': query,
      'url.fragment': query,
      'url.original': 'https://example.org/%2f?label=a%20b',
      'http.target': '/path?token=' + 'x'.repeat(500),
      nested: { 'HTTP.URL': [url] },
      query: 'unchanged',
    }),
  ).toEqual({
    'url.full': safeUrl,
    'url.query': safeQuery,
    'url.fragment': safeQuery,
    'url.original': 'https://example.org/%2f?label=a%20b',
    'http.target': '/path?token=%5BREDACTED%5D',
    nested: { 'HTTP.URL': [safeUrl] },
    query: 'unchanged',
  });
});

it('normalizes non-finite attributes recursively without bypassing redaction', () => {
  const attributes = {
    finite: 3.25,
    values: [NaN, Infinity, -Infinity, 0],
    nested: { value: NaN, authorization: Infinity },
    text: 'Infinity',
    secret: NaN,
  };
  expect(sanitizeTraceAttributes(attributes)).toEqual({
    finite: 3.25,
    values: ['NaN', 'Infinity', '-Infinity', 0],
    nested: { value: 'NaN', authorization: '<redacted>' },
    text: 'Infinity',
    secret: '<redacted>',
  });
  expect(sanitizeTraceAttributes(attributes, { sanitizeSensitiveAttributes: false })).toMatchObject(
    {
      nested: { value: 'NaN', authorization: 'Infinity' },
      secret: 'NaN',
    },
  );
  expect(Number.isNaN(attributes.values[0])).toBe(true);
});
