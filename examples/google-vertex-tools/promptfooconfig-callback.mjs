export default {
  description: 'Execute one pure local addition callback after a Vertex function proposal',
  prompts: ['Use the addition function to add {{a}} and {{b}}.'],
  providers: [
    {
      id: 'vertex:gemini-3.8-flash',
      config: {
        expressMode: false,
        region: 'global',
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'addNumbers',
                description: 'Add two finite numbers locally.',
                parameters: {
                  type: 'object',
                  properties: { a: { type: 'number' }, b: { type: 'number' } },
                  required: ['a', 'b'],
                },
              },
            ],
          },
        ],
        functionToolCallbacks: {
          addNumbers: (parametersJsonString) => {
            const { a, b } = JSON.parse(parametersJsonString);
            if (!Number.isFinite(a) || !Number.isFinite(b))
              throw new Error('Invalid addition arguments');
            return String(a + b);
          },
        },
      },
    },
  ],
  tests: [{ vars: { a: 5, b: 6 }, assert: [{ type: 'equals', value: '11' }] }],
};
