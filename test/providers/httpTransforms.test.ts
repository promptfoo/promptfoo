import { describe, expect, it } from 'vitest';
import {
  createTransformRequest,
  createTransformResponse,
} from '../../src/providers/httpTransforms';

describe('transform preview inputs', () => {
  it.each([
    { direction: 'request', create: createTransformRequest },
    { direction: 'response', create: createTransformResponse },
  ])(
    'rejects file references and unsupported types for $direction transforms',
    async ({ create, direction }) => {
      await expect(create('file://hooks.js')).rejects.toThrow('should be pre-loaded');
      // @ts-expect-error Preview inputs can arrive untyped.
      await expect(create(123)).rejects.toThrow(
        'Unsupported ' + direction + ' transform type: number',
      );
    },
  );
});

describe('response transforms', () => {
  it.each([
    'json.value',
    '(data) => data.value',
    '(data) => {\n const result = data.value;\n return result;\n}',
    'function(data) { return data.value }',
  ])('wraps the result of %s in an output envelope', async (source) => {
    const parse = await createTransformResponse(source);
    expect(parse({ value: 42 }, 'text')).toEqual({ output: 42 });
  });

  it('passes data, text and response context to a function and keeps its metadata and usage', async () => {
    const parse = await createTransformResponse(
      (data: { value: string }, text: string, ctx: { response: { status: number } }) => ({
        output: data.value,
        metadata: { text, status: ctx.response.status },
        tokenUsage: { total: 7 },
      }),
    );
    expect(
      parse({ value: 'answer' }, 'wire', {
        response: { data: 'wire', status: 201, statusText: 'Created', cached: false },
      }),
    ).toEqual({
      output: 'answer',
      metadata: { text: 'wire', status: 201 },
      tokenUsage: { total: 7 },
    });
  });

  it('wraps a primitive returned by a function', async () => {
    const parse = await createTransformResponse((data: { value: string }) => data.value);
    expect(parse({ value: 'answer' }, 'text')).toEqual({ output: 'answer' });
  });

  it('returns parsed data or raw text when no transform is configured', async () => {
    const parse = await createTransformResponse(undefined);
    expect(parse({ value: 42 }, 'text')).toEqual({ output: { value: 42 } });
    expect(parse(null, 'text')).toEqual({ output: 'text' });
  });

  it('reports runtime failures evaluating expressions', async () => {
    const parse = await createTransformResponse('json.missing.value');
    expect(() => parse({}, 'text')).toThrow('Failed to transform response');
  });
});

describe('request transforms', () => {
  it.each([
    'prompt + vars.suffix + context.evaluationId',
    'return prompt + vars.suffix + context.evaluationId',
    '(q, v, ctx) => q + v.suffix + ctx.evaluationId',
    '(q, v, ctx) => { return q + v.suffix + ctx.evaluationId }',
    'function(q, v, ctx) { return q + v.suffix + ctx.evaluationId }',
  ])('provides all three arguments to %s', async (source) => {
    const transform = await createTransformRequest(source);
    expect(
      await transform(
        'q',
        { suffix: '-' },
        { prompt: { raw: 'q', label: 'q' }, vars: {}, evaluationId: '42' },
      ),
    ).toBe('q-42');
  });

  it('wraps a rejection from a user function', async () => {
    const transform = await createTransformRequest(async () => {
      throw new Error('bad prompt');
    });
    await expect(transform('q', {})).rejects.toThrow(
      'Error in request transform function: bad prompt',
    );
  });

  it('wraps a runtime error from an inline function body', async () => {
    const transform = await createTransformRequest('return vars.missing.value');
    await expect(transform('q', {})).rejects.toThrow('Failed to transform request');
  });
});

it.each([
  ['multiline arrow', '(\n  json,\n  text\n) => json.data'],
  ['parenthesis in literal', '(json, text = "(") => json.data'],
  ['named function', 'function parse(json) { return json.data; }'],
])('invokes a %s response handler', async (_, source) => {
  const parser = await createTransformResponse(source);
  const result = parser({ data: 'value' }, '');
  expect(result.output).toBe('value');
});

it('keeps nested arrows inside a response object', async () => {
  const parser = await createTransformResponse(
    '({\n  output: json.items.map((item) => item.name),\n})',
  );
  const result = parser({ items: [{ name: 'a' }, { name: 'b' }] }, '');
  expect(result.output).toEqual(['a', 'b']);
});

it.each([
  ['multiline arrow', '(\n  prompt,\n  vars\n) => { return { text: prompt.toUpperCase() } }'],
  ['parenthesis in literal', '(prompt, vars = ")") => ({ text: prompt.toUpperCase() })'],
  ['named function', 'function build(prompt) { return { text: prompt.toUpperCase() } }'],
])('invokes a %s request handler', async (_, source) => {
  const transform = await createTransformRequest(source);
  const result = await transform('hello', {} as any);
  expect(result).toEqual({ text: 'HELLO' });
});

it('keeps nested arrows inside a request object', async () => {
  const transform = await createTransformRequest(
    '({\n  text: prompt,\n  items: vars.items.map((item) => item.toUpperCase()),\n})',
  );
  const result = await transform('hello', { items: ['a', 'b'] } as any);
  expect(result).toEqual({ text: 'hello', items: ['A', 'B'] });
});
