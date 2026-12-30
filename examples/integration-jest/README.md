# integration-jest (Prompt Testing with Jest and Vitest)

`matchers.ts` extends `expect` with similarity and rubric checks using the public Promptfoo package. The default suite supplies a local grader to exercise both matchers, including a zero similarity score and provider errors under `.not`. It requires no credentials.

## Run the tests

Download this example with

```bash
npx promptfoo@latest init --example integration-jest
cd integration-jest
```

From this directory with a [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support), run:

```bash
npm install
npm test
npm run test:vitest
```

The Jest script enables Node.js VM modules for Promptfoo's ES module dependencies. To also run the hosted test, set `OPENAI_API_KEY` and `PROMPTFOO_RUN_LIVE_EXAMPLE_TESTS=1`. That test sends the sample texts to OpenAI for embeddings and rubric grading and may incur charges.
