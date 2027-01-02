import { expect, it } from 'vitest';
import * as parts from './parts';

it('preserves native tool and schema fields', () => {
  expect(parts.functionTool(null)).toStrictEqual({ type: 'function', function: null });
  expect(parts.objectSchema({})).toStrictEqual({ type: 'object', properties: {} });
  expect(parts.jsonSchema(true)).toStrictEqual({ type: 'json_schema', json_schema: true });
});
