import { afterEach, expect, it, vi } from 'vitest';
import logger, { winstonLogger } from '../../src/logger';
import { sanitizeScriptContext } from '../../src/providers/scriptContext';
import { createMockProvider } from '../factories/provider';

import type { CallApiContextParams } from '../../src/types/providers';

const input = { prompt: { raw: 'hello', label: 'chat' }, vars: { locale: 'fr' } };

afterEach(() => {
  vi.restoreAllMocks();
});

it('diagnoses which fields a script could not receive', () => {
  const debug = vi.spyOn(logger, 'debug');
  const context = {
    ...input,
    getCache: vi.fn(),
    logger: winstonLogger,
    filters: {},
    originalProvider: createMockProvider(),
  };
  const original = { ...context };
  const { value, vars } = sanitizeScriptContext('RubyProvider', context);
  expect(value).toEqual(input);
  expect(vars).toEqual(input.vars);
  expect(context).toEqual(original);
  expect(context.originalProvider).toBe(original.originalProvider);

  const messages = JSON.stringify(debug.mock.calls);
  expect(messages).toContain('RubyProvider');
  for (const key of ['getCache', 'logger', 'filters', 'originalProvider']) {
    expect(messages).toContain(key);
  }
});

it('reports only fields actually omitted', () => {
  const debug = vi.spyOn(logger, 'debug');
  sanitizeScriptContext('PythonProvider', input);
  expect(sanitizeScriptContext('PythonProvider', undefined).value).toBeUndefined();
  expect(debug).not.toHaveBeenCalled();

  expect(sanitizeScriptContext('PythonProvider', { ...input, getCache: vi.fn() }).value).toEqual(
    input,
  );
  const messages = JSON.stringify(debug.mock.calls);
  expect(messages).toContain('PythonProvider');
  expect(messages).toContain('getCache');
  expect(messages).not.toMatch(/filters|logger|originalProvider/);
});

it('skips host-only getters and circular links to the original context', () => {
  const getLogger = vi.fn(() => {
    throw new Error('logger must not be read');
  });
  const context: CallApiContextParams = {
    prompt: { raw: '', label: '' },
    vars: {},
    get logger() {
      return getLogger();
    },
    originalProvider: createMockProvider({ id: 'private' }),
  };
  context.test = { metadata: { context, nested: [context] } };
  const { value: copy } = sanitizeScriptContext('GolangProvider', Object.freeze(context));
  expect(JSON.parse(JSON.stringify(copy))).toEqual({
    prompt: context.prompt,
    vars: {},
    test: { metadata: { nested: [null] } },
  });
  expect(getLogger).not.toHaveBeenCalled();
  expect(context.test.metadata?.context).toBe(context);
});

it('honors prototype JSON redaction and filters the projected context too', () => {
  class Context {
    prompt = { raw: '', label: '' };
    vars = {};
    internal = 'private';
    toJSON(key: string) {
      return { key, vars: this.vars, originalProvider: this.internal, back: this };
    }
  }
  const context = Object.freeze(new Context());
  expect(JSON.stringify(sanitizeScriptContext('ScriptCompletionProvider', context, '').value)).toBe(
    '{"key":"","vars":{}}',
  );
  expect(JSON.stringify(sanitizeScriptContext('GolangProvider', context).value)).toBe(
    '{"key":"2","vars":{}}',
  );
});

it('matches native JSON for boxed primitives, array indexes, and raw JSON', () => {
  const values = Object.assign([Object(7), Object('Ada'), Object(false)], {
    *[Symbol.iterator]() {
      yield 'different';
    },
  });
  const context = {
    prompt: { raw: '', label: '' },
    vars: {
      values,
      date: new Date(0),
      integer: Reflect.get(JSON, 'rawJSON')('9007199254740993'),
    },
  };

  expect(JSON.stringify(sanitizeScriptContext('PythonProvider', context).value)).toBe(
    JSON.stringify(context),
  );
});

it('keeps a nested JSON hook that replaces a back-reference with a scalar', () => {
  const item = {
    toJSON(key: string) {
      return key === 'self' ? 'back-reference' : this;
    },
  };
  Object.assign(item, { self: item });
  const context = { prompt: { raw: '', label: '' }, vars: { item } };

  expect(JSON.stringify(sanitizeScriptContext('PythonProvider', context).value)).toBe(
    JSON.stringify(context),
  );
});
