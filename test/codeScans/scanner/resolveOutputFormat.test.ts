import { expect, it } from 'vitest';
import { resolveOutputFormat } from '../../../src/codeScan/scanner';

it('defaults to text and lets --json override Commander’s text default', () => {
  expect(resolveOutputFormat({})).toBe('text');
  expect(resolveOutputFormat({ format: 'text', json: true })).toBe('json');
  expect(resolveOutputFormat({ format: 'json', json: true })).toBe('json');
});

it('lists the accepted formats in errors for unknown formats', () => {
  expect(() => resolveOutputFormat({ format: 'xml' })).toThrow(
    /Invalid output format "xml".*text, json, sarif/,
  );
});
