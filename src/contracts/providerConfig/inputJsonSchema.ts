import { z } from 'zod';

/** Provider documents describe authoring inputs and must represent every field. */
export function inputJsonSchema<T extends z.ZodType>(schema: T) {
  return z.toJSONSchema(schema, { target: 'draft-07', io: 'input', unrepresentable: 'throw' });
}
