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
  ['wrapped arrow', '((json) => json.data)'],
  ['arrow with a final line comment', '(\n json\n) => json.data // value'],
  ['arrow with a trailing comment', '(json) => json.data /* value */'],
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
  [
    'named function with line comment',
    'function build(prompt) {return {text: prompt.toUpperCase()}} // end',
  ],
  ['named function', 'function build(prompt) { return { text: prompt.toUpperCase() } }'],
])('invokes a %s request handler', async (_, source) => {
  const transform = await createTransformRequest(source);
  const result = await transform('hello', {});
  expect(result).toEqual({ text: 'HELLO' });
});

it('keeps nested arrows inside a request object', async () => {
  const transform = await createTransformRequest(
    '({\n  text: prompt,\n  items: vars.items.map((item) => item.toUpperCase()),\n})',
  );
  const result = await transform('hello', { items: ['a', 'b'] });
  expect(result).toEqual({ text: 'hello', items: ['A', 'B'] });
});

it('returns a request object even when its nested callback contains return', async () => {
  const send = await createTransformRequest(
    '({\n items: vars.items.map((item) => { return item.toUpperCase() })\n})',
  );
  expect(await send('hello', { items: ['a'] })).toEqual({ items: ['A'] });
});

it('keeps a named helper declaration in a request body', async () => {
  const transform = await createTransformRequest(
    'function build(p) { return { text: p }; } return build(prompt);',
  );
  expect(await transform('hello', {})).toEqual({ text: 'hello' });
});

it.each([
  'function parse(json) { return Promise.resolve(json.data); }',
  '(json,\n text) => Promise.reject("unavailable")',
])('rejects a Promise returned by the synchronous response transform %s', async (source) => {
  const parse = await createTransformResponse(source);
  expect(() => parse({ data: 'answer' }, '')).toThrow('synchronous result');
});

it('continues to await request transform results', async () => {
  const transform = await createTransformRequest('function send(p) { return Promise.resolve(p); }');
  expect(await transform('hello', {})).toBe('hello');
});

it('keeps lexical new.target available inside inline arrows', async () => {
  const send = await createTransformRequest('(p) => new.target ? "other" : p');
  const parse = await createTransformResponse('(j) => new.target ? "other" : j.data');
  expect(await send('hello', {})).toBe('hello');
  expect(parse({ data: 'hello' }, '')).toEqual({ output: 'hello' });
});

it('preserves bound request and response functions', async () => {
  const send = await createTransformRequest(
    'function(p) { return this.prefix + p; }.bind({prefix: "out-"})',
  );
  const parse = await createTransformResponse(
    'function(j) { return this.prefix + j.data; }.bind({prefix: "in-"})',
  );
  expect(await send('hello', {})).toBe('out-hello');
  expect(parse({ data: 'hello' }, '')).toEqual({ output: 'in-hello' });
});

it.each([
  'function (p) { return this.prefix + p; }["b" + "ind"]({ prefix: "sent:" })',
  '(() => (p) => "sent:" + p)()',
])('keeps an existing callable request transform %s', async (source) => {
  const send = await createTransformRequest(source);
  expect(await send('hi', {})).toBe('sent:hi');
});

it('does not invoke a function selected by an expression with a nested arrow', async () => {
  const callback = () => 'unexpected';
  const parse = await createTransformResponse('(\n[0].map((x) => json.callback)[0]\n)');
  expect(parse({ callback }, '').output).toBe(callback);
});

it('observes both rejected fields of an inline response', async () => {
  const parse = await createTransformResponse(
    'function parse() { return { output: Promise.reject("out"), error: Promise.reject("err") }; }',
  );
  expect(() => parse({}, '')).toThrow('synchronous result');
});

it('keeps the receiver of a selected method', async () => {
  const parse = await createTransformResponse(
    '((object) => object)({ prefix: "seen:", read(j) { return this.prefix + j.data; } }).read',
  );
  expect(parse({ data: 'answer' }, '')).toEqual({ output: 'seen:answer' });
});
