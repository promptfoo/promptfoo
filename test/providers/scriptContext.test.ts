import { beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { sanitizeScriptContext } from '../../src/providers/scriptContext';
import { createMockProvider } from '../factories/provider';

import type { CallApiContextParams } from '../../src/types/index';

const { createWarningOrderedLoggerFactory } = await vi.hoisted(
  () => import('../factories/moduleMocks'),
);

vi.mock('../../src/logger', createWarningOrderedLoggerFactory());

describe('sanitizeScriptContext', () => {
  beforeEach(() => {
    vi.mocked(logger.debug).mockClear();
  });

  it('returns undefined when context is undefined', () => {
    expect(sanitizeScriptContext('PythonProvider', undefined).value).toBeUndefined();
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('strips non-serializable keys and logs them', () => {
    const originalProvider = createMockProvider({ id: 'x' });
    const context = {
      vars: { foo: 'bar' },
      getCache: vi.fn(),
      logger: { debug: vi.fn() },
      filters: { uppercase: () => '' },
      originalProvider,
    } as unknown as CallApiContextParams;

    const { value: sanitized } = sanitizeScriptContext('PythonProvider', context);

    expect(sanitized).toEqual({ vars: { foo: 'bar' } });
    expect(sanitized).not.toHaveProperty('getCache');
    expect(sanitized).not.toHaveProperty('logger');
    expect(sanitized).not.toHaveProperty('filters');
    expect(sanitized).not.toHaveProperty('originalProvider');

    expect(logger.debug).toHaveBeenCalledTimes(1);
    const message = vi.mocked(logger.debug).mock.calls[0][0] as string;
    expect(message).toBe(
      'PythonProvider sanitized context: stripped non-serializable keys [getCache, logger, filters, originalProvider]',
    );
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
    expect(
      JSON.stringify(sanitizeScriptContext('ScriptCompletionProvider', context, '').value),
    ).toBe('{"key":"","vars":{}}');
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

  it('does not mutate the caller-owned context', () => {
    const originalProvider = createMockProvider({ id: 'x' });
    const context = {
      vars: { foo: 'bar' },
      getCache: vi.fn(),
      logger: { debug: vi.fn() },
      filters: { uppercase: () => '' },
      originalProvider,
    } as unknown as CallApiContextParams;

    sanitizeScriptContext('RubyProvider', context);

    expect(context.getCache).toBeDefined();
    expect(context.logger).toBeDefined();
    expect(context.filters).toBeDefined();
    expect(context.originalProvider).toBe(originalProvider);
  });

  it('does not log when no non-serializable keys are present', () => {
    const context = { vars: { foo: 'bar' } } as unknown as CallApiContextParams;

    const { value: sanitized } = sanitizeScriptContext('PythonProvider', context);

    expect(sanitized).toEqual({ vars: { foo: 'bar' } });
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('uses the provided provider label in the log message', () => {
    const context = {
      vars: {},
      logger: { debug: vi.fn() },
    } as unknown as CallApiContextParams;

    sanitizeScriptContext('RubyProvider', context);

    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.debug).mock.calls[0][0]).toContain('RubyProvider');
  });

  it('only strips keys that are actually present', () => {
    const context = {
      vars: { foo: 'bar' },
      getCache: vi.fn(),
    } as unknown as CallApiContextParams;

    const { value: sanitized } = sanitizeScriptContext('PythonProvider', context);

    expect(sanitized).toEqual({ vars: { foo: 'bar' } });
    expect(sanitized).not.toHaveProperty('getCache');
    expect(logger.debug).toHaveBeenCalledTimes(1);
    const message = vi.mocked(logger.debug).mock.calls[0][0] as string;
    expect(message).toContain('getCache');
    expect(message).not.toContain('logger');
    expect(message).not.toContain('filters');
    expect(message).not.toContain('originalProvider');
  });
});
