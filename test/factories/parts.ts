// Test the provider's validation with the original payload, even for malformed parts.
export const inputImage = <T>(image_url: T) => ({ type: 'input_image' as const, image_url });
export const imageUrl = <T>(image_url: T) => ({ type: 'image_url' as const, image_url });
export const image = <T>(source: T) => ({ type: 'image' as const, source });
export const user = <T>(parts: T) => ({ role: 'user' as const, parts });
export const model = <T>(parts: T) => ({ role: 'model' as const, parts });
export const toolCalls = <T>(tool_calls: T) => ({ role: 'assistant' as const, tool_calls });
export const functionTool = <T>(definition: T) => ({
  type: 'function' as const,
  function: definition,
});
export const objectSchema = <T>(properties: T) => ({ type: 'object' as const, properties });
export const jsonSchema = <T>(json_schema: T) => ({ type: 'json_schema' as const, json_schema });
