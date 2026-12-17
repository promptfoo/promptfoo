import { expect, it } from 'vitest';
import * as parts from './parts';

it('preserves native image, message, tool and schema fields', () => {
  expect(parts.inputImage('url')).toStrictEqual({ type: 'input_image', image_url: 'url' });
  expect(parts.imageUrl(null)).toStrictEqual({ type: 'image_url', image_url: null });
  expect(parts.image('data')).toStrictEqual({ type: 'image', source: 'data' });
  expect(parts.user([])).toStrictEqual({ role: 'user', parts: [] });
  expect(parts.model('hi')).toStrictEqual({ role: 'model', parts: 'hi' });
  expect(parts.toolCalls([])).toStrictEqual({ role: 'assistant', tool_calls: [] });
  expect(parts.functionTool(null)).toStrictEqual({ type: 'function', function: null });
  expect(parts.objectSchema({})).toStrictEqual({ type: 'object', properties: {} });
  expect(parts.jsonSchema(true)).toStrictEqual({ type: 'json_schema', json_schema: true });
});
