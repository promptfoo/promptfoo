import { readFileSync } from 'node:fs';
import path from 'node:path';

import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { expect, it } from 'vitest';

function asset(file: string) {
  return JSON.parse(readFileSync(path.join(__dirname, '../site/static', file), 'utf8'));
}

const schema = asset('schemas/modelaudit/modelaudit-scan-result.schema.json');

it('publishes the ModelAudit schema identifier and operational error semantics', () => {
  expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
  expect(schema.$id).toBe(
    'https://www.promptfoo.dev/schemas/modelaudit/modelaudit-scan-result.schema.json',
  );
  expect(schema.properties.has_errors.description).toBe(
    'Whether operational errors occurred during scanning',
  );
});

it('validates the public example against its schema', () => {
  const example = asset('examples/modelaudit/modelaudit-scan-result.example.json');
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  expect(ajv.validate(schema, example), JSON.stringify(ajv.errors)).toBe(true);
});
