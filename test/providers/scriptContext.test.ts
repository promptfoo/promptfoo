import { afterEach, expect, it, vi } from 'vitest';
import logger, { winstonLogger } from '../../src/logger';
import { sanitizeScriptContext } from '../../src/providers/scriptContext';
import { createMockProvider } from '../factories/provider';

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
  sanitizeScriptContext('RubyProvider', context);

  const messages = JSON.stringify(debug.mock.calls);
  expect(messages).toContain('RubyProvider');
  for (const key of ['getCache', 'logger', 'filters', 'originalProvider']) {
    expect(messages).toContain(key);
  }
});

it('reports only fields actually omitted', () => {
  const debug = vi.spyOn(logger, 'debug');
  sanitizeScriptContext('PythonProvider', input);
  sanitizeScriptContext('PythonProvider', undefined);
  expect(debug).not.toHaveBeenCalled();

  sanitizeScriptContext('PythonProvider', { ...input, getCache: vi.fn() });
  const messages = JSON.stringify(debug.mock.calls);
  expect(messages).toContain('PythonProvider');
  expect(messages).toContain('getCache');
  expect(messages).not.toMatch(/filters|logger|originalProvider/);
});
