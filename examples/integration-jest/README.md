# integration-jest (Prompt Testing with Jest and Vitest)

Install the Promptfoo package and add two custom test matchers to Jest or Vitest. The default tests use an identical synthetic string and mocked grader failures; they do not call a model or embedding service.

## Run the tests

Start at the root of a [source checkout](../README.md#run-the-checked-in-version). The Jest script enables Node.js VM modules so Jest can load Promptfoo’s ES module dependencies.

```bash
cd examples/integration-jest
npm install
npm test
# or: npm run test:vitest
```

Use a [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support). Installing packages may contact npm. `matchers.ts` imports the public `promptfoo` package and throws a stage-only error when a grader fails, so `.not` cannot convert that error into a pass. The similarity adapter also rejects a genuine zero score because the current public API does not distinguish it from some provider errors.

Two hosted checks run only when `PROMPTFOO_RUN_LIVE_EXAMPLE_TESTS=1`. Review them before opting in: the similarity test sends both strings to OpenAI's embedding API, while the rubric test sends the output and rubric to the selected OpenAI text grader. Set `OPENAI_API_KEY` only for those tests. The embedding check can make two API calls; the rubric check can make one, before retries. Test-runner errors omit the strings and grader reason, but provider logging, vendor retention, and independently configured telemetry have separate behavior.
