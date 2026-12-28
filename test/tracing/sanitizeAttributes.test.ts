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

it('truncates argument aliases when received telemetry claims a hosted owner', () => {
  const args = JSON.stringify({ input: 'x'.repeat(410) + 'private suffix' });
  const attributes = {
    'promptfoo.openai.hosted_trace': '6f3b409971b19c81',
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.call.arguments': args,
    'tool.arguments': args,
  };
  const hidden = sanitizeTraceAttributes(
    { ...attributes, 'otel.span.kind': 'client' },
    { redactAttributes: ['tool.arguments'] },
  );
  expect(hidden['gen_ai.tool.call.arguments']).toBe('[REDACTED]');
  const nested = sanitizeTraceAttributes({ nested: attributes }).nested;
  const legacy = sanitizeTraceAttributes({ ...attributes, 'otel.span.kind': 'client' });
  for (const sanitized of [nested, legacy]) {
    expect(sanitized['gen_ai.tool.call.arguments']).toBe(args.slice(0, 400) + '…');
    expect(sanitized['tool.arguments']).toBe(args.slice(0, 400) + '…');
  }
});
