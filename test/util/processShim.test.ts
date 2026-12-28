import { afterEach, expect, it, vi } from 'vitest';
import {
  _createBrowserProcessShim,
  _isBrowserEnvironment,
  getProcessShim,
} from '../../src/util/processShim';

afterEach(() => vi.unstubAllGlobals());

const worker = { importScripts: () => {} };

it('keeps require available when DOM and worker globals exist in Node', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('self', worker);
  const path = getProcessShim().mainModule!.require('node:path');
  expect(path.basename('a/file')).toBe('file');
});

it.each([
  ['window', {}],
  ['self', worker],
] as const)('recognizes %s without Node and withholds require', (name, value) => {
  vi.stubGlobal(name, value);
  vi.stubGlobal('process', { env: {} });
  const browser = _isBrowserEnvironment();
  const shim = getProcessShim();
  vi.unstubAllGlobals();
  expect(browser).toBe(true);
  expect(() => shim.mainModule!.require('node:fs')).toThrow(
    'require() is not available in browser transforms',
  );
});

it('provides an empty environment to browser transforms', () => {
  expect(_createBrowserProcessShim().env).toEqual({});
});
