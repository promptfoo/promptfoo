import { evaluate } from 'promptfoo';

export default class RecursiveEvalProvider {
  config = { maxRetries: 2 };
  outerCalls = 0;
  childCalls = 0;

  id() {
    return 'recursive-eval';
  }

  async callApi() {
    this.outerCalls++;
    const child = {
      id: () => 'recursive-eval-child',
      config: { maxRetries: 1 },
      callApi: async () => {
        this.childCalls++;
        return {
          output: 'Too many requests',
          metadata: {
            http: {
              status: 429,
              statusText: 'Too Many Requests',
              headers: { 'retry-after-ms': '0' },
            },
          },
        };
      },
    };
    const evaluation = await evaluate(
      {
        prompts: ['Inner evaluation'],
        providers: [child],
        tests: [{ vars: {} }],
        writeLatestResults: false,
      },
      { cache: false, maxConcurrency: 1 },
    );
    const {
      results: [row],
    } = await evaluation.toEvaluateSummary();
    return {
      ...row.response,
      error: row.error ?? undefined,
      metadata: {
        ...row.response?.metadata,
        outerCalls: this.outerCalls,
        childCalls: this.childCalls,
      },
    };
  }
}
