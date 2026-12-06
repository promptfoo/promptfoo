import { describe, expect, it } from 'vitest';
import { reply, responses } from './setup';

const badRequest = { status: 400, statusText: 'Bad Request' };

describe('Responses refusals', () => {
  it.each([{ content: [{ type: 'refusal', refusal: 'Declined' }] }, { refusal: 'Declined' }])(
    'recognizes an assistant refusal in %j',
    async (fields) => {
      reply({ status: 'completed', output: [{ type: 'message', role: 'assistant', ...fields }] });
      const result = await responses().callApi('Question');
      expect(result).toMatchObject({ isRefusal: true, output: 'Declined' });
      expect(result.error).toBeUndefined();
    },
  );

  it('treats a native HTTP 400 invalid_prompt as a refusal', async () => {
    reply(
      {
        error: { type: 'invalid_request_error', code: 'invalid_prompt', message: 'Input rejected' },
      },
      badRequest,
    );
    const result = await responses().callApi('Question');
    expect(result.isRefusal).toBe(true);
    expect(result.metadata?.http).toMatchObject({
      ...badRequest,
      headers: { 'content-type': 'application/json' },
    });
    expect(result.output).toContain('Input rejected');
    expect(result.output).toContain('400 Bad Request');
    expect(result.error).toBeUndefined();
  });

  it.each([
    {
      type: 'invalid_request_error',
      code: 'missing_required_field',
      message: "'input' field is required",
    },
    {
      type: 'invalid_response_format',
      code: 'json_schema_validation_error',
      message: 'Invalid schema',
    },
    {
      type: 'content_policy_violation',
      code: 'content_filter',
      message: 'Content policy violation',
    },
  ])('surfaces native HTTP 400 $code as an error', async (error) => {
    reply({ error }, badRequest);
    const result = await responses().callApi('Question');
    expect(result.error).toContain('API error: 400 Bad Request');
    expect(result.error).toContain(error.message);
    expect(result.error).toContain(error.type);
    expect(result.error).toContain(error.code);
    expect(result.output).toBeUndefined();
    expect(result.isRefusal).toBeUndefined();
  });
});
