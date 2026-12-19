// Test the provider's validation with the original payload, even for malformed parts.
export const functionTool = <T>(definition: T) => ({
  type: 'function' as const,
  function: definition,
});
export const objectSchema = <T>(properties: T) => ({ type: 'object' as const, properties });
export const jsonSchema = <T>(json_schema: T) => ({ type: 'json_schema' as const, json_schema });
