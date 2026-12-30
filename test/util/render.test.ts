import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderEnvOnlyInObject, renderVarsInObject } from '../../src/util/render';
import { mockProcessEnv } from './utils';

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({
    PROMPTFOO_DISABLE_TEMPLATING: undefined,
    HOST: 'example.com',
    PORT: '8080',
    MISSING: undefined,
  });
});
afterEach(() => restoreEnv());

describe('rendering runtime variables', () => {
  it('distinguishes no runtime context from an empty one', () => {
    const template = '{{ env.HOST }} {{ name }}!';
    expect(renderVarsInObject(template)).toBe(template);
    expect(renderVarsInObject(template, {})).toBe('example.com !');
  });

  it('renders nested values and keeps non-string fields in place', () => {
    const input = { body: [[{ text: 'hi {{name}}' }], 0, false, null], extra: undefined };
    expect(renderVarsInObject(input, { name: 'Ada' })).toStrictEqual({
      body: [[{ text: 'hi Ada' }], 0, false, null],
      extra: undefined,
    });
  });

  it('passes context to functions and keeps their returned text literal', () => {
    const body = ({ vars }: { vars: { name: string } }) => ({ items: [vars.name, '{{env.HOST}}'] });
    expect(renderVarsInObject({ body }, { name: 'Ada' })).toEqual({
      body: { items: ['Ada', '{{env.HOST}}'] },
    });
  });
});

it('honors disabled templating for both load-time and runtime values', () => {
  mockProcessEnv({ PROMPTFOO_DISABLE_TEMPLATING: 'true' });
  const input = { message: '{{ env.HOST }} {{ name }}' };
  expect(renderVarsInObject(input, { name: 'Ada' })).toEqual({
    message: '{{ env.HOST }} {{ name }}',
  });
  expect(renderEnvOnlyInObject(input)).toEqual({ message: '{{ env.HOST }} {{ name }}' });
});

describe('rendering env when loading a config', () => {
  it('renders only env templates in mixed nested provider settings', () => {
    mockProcessEnv({ 'API-KEY': 'a$&.b', EMPTY: '' });
    const later = "{{ vars.user | default('guest') }} {{ context }} {{ prompt }}";
    const config = {
      url: 'https://{{env.HOST}}:{{ env.PORT }}/{{vars.id}}',
      headers: [{ auth: `{{env['API-KEY']}}/{{env["API-KEY"]}}/{{env.EMPTY}}` }],
      body: ['{{\n env.HOST\n}} ' + later, 0, false, null, undefined],
    };
    expect(renderEnvOnlyInObject(config)).toStrictEqual({
      url: 'https://example.com:8080/{{vars.id}}',
      headers: [{ auth: 'a$&.b/a$&.b/' }],
      body: ['example.com ' + later, 0, false, null, undefined],
    });
  });

  it('applies filters to missing and present values including arguments containing a brace', () => {
    expect(
      renderEnvOnlyInObject([
        "{{ env.MISSING | default('guest}') | upper }}",
        "{{ env.HOST | default('}') }}",
      ]),
    ).toEqual(['GUEST}', 'example.com']);
  });

  it('preserves unresolved and invalid expressions and continues after them', () => {
    const literal = "{{env.MISSING}} {{env['MISSING']}} {{env.HOST | nonexistent_filter}}";
    expect(renderEnvOnlyInObject(literal + ' {{env.HOST}}')).toBe(literal + ' example.com');
  });

  it('preserves conversation data while rendering its sibling', () => {
    const vars = { _conversation: [{ output: '{{ env.HOST }}' }], current: '{{ env.HOST }}' };
    expect(renderEnvOnlyInObject({ vars })).toEqual({
      vars: { _conversation: [{ output: '{{ env.HOST }}' }], current: 'example.com' },
    });
  });

  it('merges overrides by default and omits process values with replaceBase', () => {
    const overrides = { HOST: 'local', MISSING: 'east' } as Record<string, string>;
    const template = '{{env.HOST}}:{{env.PORT}}/{{env.MISSING}}';
    expect(renderEnvOnlyInObject(template, overrides)).toBe('local:8080/east');
    expect(renderEnvOnlyInObject(template, overrides, true)).toBe('local:{{env.PORT}}/east');
  });

  it('defers enumerating overrides until encountering env and reuses the merge (#11395)', () => {
    const enumerate = vi.fn(Reflect.ownKeys);
    const overrides = new Proxy<Record<string, string>>({ HOST: 'local' }, { ownKeys: enumerate });
    renderEnvOnlyInObject(['{{ vars.q }}', { q: 'plain' }], overrides);
    expect(enumerate).not.toHaveBeenCalled();
    expect(
      renderEnvOnlyInObject(
        {
          one: '{{env.HOST}}',
          many: ['{{env.HOST}}:{{env.PORT}}', '{{env.MISSING}}'],
        },
        overrides,
      ),
    ).toEqual({ one: 'local', many: ['local:8080', '{{env.MISSING}}'] });
    expect(enumerate).toHaveBeenCalledTimes(1);
  });

  it('resolves env amid runtime templates beyond the former 50k limit (#8110)', () => {
    const prefix = 'x'.repeat(50001);
    expect(renderEnvOnlyInObject(prefix + '{{env.HOST}} {{vars.test}}')).toBe(
      prefix + 'example.com {{vars.test}}',
    );
  });

  it.each([
    ['{{ env.HOST }}{{ env.HOST }}', 'example.comexample.com'],
    ['{{ env.HOST }}}', 'example.com}'],
    ['{{{ env.HOST }}', '{{{ env.HOST }}'],
    ['{{ vars.a {{ env.HOST }}', '{{ vars.a {{ env.HOST }}'],
    ['{{ env.HOST } }} and {{ env.HOST }}', '{{ env.HOST } }} and example.com'],
    ['{{ env.HOST }} then {{ env.HOST', 'example.com then {{ env.HOST'],
    ['}} {{ env.HOST', '}} {{ env.HOST'],
  ])('should find template boundaries in %j', (template, expected) => {
    expect(renderEnvOnlyInObject(template)).toBe(expected);
  });

  it('should scan strings with many unclosed templates in linear time', () => {
    // A backtracking pattern takes minutes on this input.
    const unclosed = '{{ env.HOST '.repeat(200_000);
    expect(renderEnvOnlyInObject(unclosed)).toBe(unclosed);
    expect(renderEnvOnlyInObject(`{{ env.HOST }}${unclosed}`)).toBe(`example.com${unclosed}`);
  });
});

it('preserves own __proto__ keys through provider config and runtime rendering', () => {
  const input = { ['__proto__']: { text: '{{ env.TEST_ENV_VAR }} {{ variable }}' } };
  const config = renderEnvOnlyInObject(input, { TEST_ENV_VAR: 'Hello' });
  const rendered = renderVarsInObject(config, { variable: 'world' });

  expect(Object.getPrototypeOf(rendered)).toBe(Object.prototype);
  expect(Object.hasOwn(rendered, '__proto__')).toBe(true);
  expect(rendered.__proto__.text).toBe('Hello world');
});

it('keeps inherited enumerable config values through provider config and runtime rendering', () => {
  const input = Object.assign(Object.create({ temperature: 0, label: '{{ variable }}' }), {
    seed: 1,
  });
  const config = renderEnvOnlyInObject(input, {});
  expect(config).toEqual({ seed: 1, temperature: 0, label: '{{ variable }}' });
  expect(renderVarsInObject(input, { variable: 'world' })).toEqual({
    seed: 1,
    temperature: 0,
    label: 'world',
  });
});

it('renders callback paths without evaluating functions or inherited getters', () => {
  const callback = vi.fn();
  const inherited = vi.fn();
  const prototype = Object.defineProperty({}, 'inherited', { enumerable: true, get: inherited });
  const input = {
    functionToolCallbacks: Object.assign(Object.create(prototype), {
      path: 'file://{{ env.TEST_ENV_VAR }}/{{ name }}.js',
      callback,
    }),
  };
  const rendered = renderEnvOnlyInObject(input, { TEST_ENV_VAR: 'tools' });
  expect(renderVarsInObject(rendered, { name: 'lookup' })).toEqual({
    functionToolCallbacks: { path: 'file://tools/lookup.js', callback },
  });
  expect(callback).not.toHaveBeenCalled();
  expect(inherited).not.toHaveBeenCalled();
});
