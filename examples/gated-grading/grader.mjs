import { assertions } from 'promptfoo';

const shapeCheck = {
  type: 'is-json',
  value: {
    type: 'object',
    required: ['answer'],
    properties: { answer: { type: 'string', minLength: 1 } },
    additionalProperties: false,
  },
};

export default async function grade(output, context) {
  const input = {
    prompt: context.prompt,
    test: context.test,
    vars: context.vars,
    providerResponse: { ...context.providerResponse, output },
  };
  const shape = await assertions.runAssertion({ ...input, assertion: shapeCheck });
  if (!shape.pass) {
    return {
      ...shape,
      reason: `Shape gate failed; judge not called: ${shape.reason}`,
      componentResults: [shape],
    };
  }
  const judgment = await assertions.runAssertion({
    ...input,
    assertion: {
      type: 'llm-rubric',
      value: 'The JSON answer correctly answers this question: {{question}}',
    },
  });
  return { ...judgment, componentResults: [shape, judgment] };
}
