import { OpenAIProvider, setDefaultModelProvider, setTracingDisabled } from '@openai/agents';
import OpenAI from 'openai';

export const emptyParameters = {
  type: 'object' as const,
  properties: {},
  required: [],
  additionalProperties: false as const,
};

export type WireRequest = Record<string, unknown>;
export type WireOutput = Record<string, unknown>;
type Reply = WireOutput[] | Response;

export function finalOutput(text = 'Done.'): WireOutput[] {
  return [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  ];
}

export function functionOutput(name: string, args = '{}'): WireOutput[] {
  return [{ type: 'function_call', name, arguments: args, status: 'completed' }];
}

/** Exercise the real Runner and OpenAI client, scripting only the Responses HTTP reply. */
export function installResponsesApi(reply: (request: WireRequest) => Reply | Promise<Reply>) {
  const requests: WireRequest[] = [];
  const client = new OpenAI({
    apiKey: 'test-key',
    baseURL: 'https://agents.invalid/v1',
    maxRetries: 0,
    fetch: async (url, options) => {
      if (String(url) !== 'https://agents.invalid/v1/responses' || options?.method !== 'POST') {
        throw new Error('Unexpected request: ' + options?.method + ' ' + url);
      }
      const request: WireRequest = JSON.parse(String(options.body));
      const index = requests.push(request);
      if (index > 24) {
        throw new Error('Script exceeded 24 requests');
      }
      const result = await reply(request);
      if (result instanceof Response) {
        return result;
      }
      const output = result.map((item, offset) => ({
        id: `item_${index}_${offset}`,
        ...(item.type === 'function_call' && { call_id: `call_${index}_${offset}` }),
        ...item,
      }));
      return Response.json({
        id: 'response_' + index,
        object: 'response',
        created_at: 0,
        status: 'completed',
        model: request.model,
        output,
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          total_tokens: 14,
          input_tokens_details: { cached_tokens: 3 },
          output_tokens_details: {
            reasoning_tokens: 2,
            accepted_prediction_tokens: 1,
            rejected_prediction_tokens: 4,
          },
        },
      });
    },
  });
  setTracingDisabled(true);
  setDefaultModelProvider(
    new OpenAIProvider({
      openAIClient: client as unknown as NonNullable<
        ConstructorParameters<typeof OpenAIProvider>[0]
      >['openAIClient'],
      useResponses: true,
      useResponsesWebSocket: false,
      cacheResponsesWebSocketModels: false,
    }),
  );
  return requests;
}

export function restoreModelProvider() {
  setDefaultModelProvider(new OpenAIProvider({ cacheResponsesWebSocketModels: false }));
  setTracingDisabled(false);
}
