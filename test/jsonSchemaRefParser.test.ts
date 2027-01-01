import { execFileSync } from 'node:child_process';
import path from 'node:path';

import $RefParser from '@apidevtools/json-schema-ref-parser';
import { describe, expect, it } from 'vitest';

describe('JSON schema reference parser object inputs', () => {
  it.each(['parse', 'resolve', 'bundle', 'dereference'] as const)(
    '%s handles internal references without a global Buffer',
    (method) => {
      // Removing Buffer in a child keeps Node-backed consumers and the test worker isolated.
      const output = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import assert from 'node:assert/strict';
import Parser from '@apidevtools/json-schema-ref-parser';
// Node lazily initializes Headers using Buffer; initialize it before modeling browser globals.
assert.equal(typeof Headers, 'function');
Reflect.deleteProperty(globalThis, 'Buffer');
assert.equal(typeof Buffer, 'undefined');
const schema = {
  type: 'object',
  $defs: { value: { type: 'string' } },
  properties: { value: { $ref: '#/$defs/value' } },
};
const result = await Parser.${method}(schema);
if (${JSON.stringify(method)} === 'parse') {
  assert.equal(result, schema);
} else if (${JSON.stringify(method)} === 'resolve') {
  assert.equal(result.get('#/properties/value'), schema.$defs.value);
} else if (${JSON.stringify(method)} === 'bundle') {
  assert.deepEqual(result.properties.value, { $ref: '#/$defs/value' });
  assert.deepEqual(result.$defs.value, { type: 'string' });
} else {
  assert.equal(result.properties.value, schema.$defs.value);
}
process.stdout.write(JSON.stringify({ method: ${JSON.stringify(method)}, success: true }));`,
        ],
        {
          cwd: path.resolve(import.meta.dirname, '..'),
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      expect(JSON.parse(output)).toEqual({ method, success: true });
    },
  );

  it('rejects a Buffer as the root schema when Buffer is available', async () => {
    await expect($RefParser.parse(Buffer.from('{}'))).rejects.toThrow(SyntaxError);
  });

  it.each([new Uint8Array([1]), new DataView(new ArrayBuffer(1))])(
    'preserves a non-Buffer view passed to parse: %s',
    async (view) => {
      await expect($RefParser.parse(view)).resolves.toBe(view);
    },
  );
});
