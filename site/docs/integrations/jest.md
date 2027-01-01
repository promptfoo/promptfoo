---
sidebar_label: Jest & Vitest
description: Use Promptfoo matchers to test semantic similarity and LLM rubrics in Jest or Vitest. Run local tests and optionally use an OpenAI grader.
---

import JestExampleImage from '../assets/jest-example.png';

# Testing prompts with Jest and Vitest

`promptfoo` can be integrated with test frameworks like [Jest](https://jestjs.io/) and [Vitest](https://vitest.dev/) to evaluate prompts as part of existing testing and CI workflows.

This guide includes examples that show how to create test cases for desired prompt quality using semantic similarity and LLM grading. You can also skip to the [full example code](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-jest).

For more information on supported checks, see the [Assertions & Metrics documentation](/docs/configuration/expected-outputs/).

## Prerequisites

Use a [supported Node.js version](/docs/installation/#nodejs-runtime-support). Download the example and install its dependencies.

```sh
npx promptfoo@latest init --example integration-jest
cd integration-jest
npm install
```

Check the downloaded README before running tests. The CLI may fetch a tagged release with different dependencies or graders.

## Creating custom matchers

The example's [matchers.ts](https://github.com/promptfoo/promptfoo/blob/main/examples/integration-jest/matchers.ts) uses `expect.extend` and the public `assertions` API. To use it in an existing project, copy the file and install `promptfoo` as a dev dependency. For JavaScript, remove the type annotations and the `declare global` block.

- `toMatchSemanticSimilarity` compares two strings against a similarity threshold. It passes `this.isNot` to Promptfoo and accounts for the test framework's inversion of `pass`. This keeps grader errors from passing under `.not` and accepts zero as a valid score.
- `toPassLLMRubric` checks a string against a rubric and throws if the grader returns an error.

## Writing tests

Register the matchers in a test or setup file and await each assertion. This example uses a local provider that scores exact matches as 1 and every other pair as 0.

```javascript
import { installJestMatchers } from './matchers';

installJestMatchers();

const provider = {
  id: () => 'local-grader',
  callSimilarityApi: async (a, b) => ({ similarity: a === b ? 1 : 0 }),
};

it('checks a match and a mismatch', async () => {
  await expect('one').toMatchSemanticSimilarity('one', 0.8, { provider });
  await expect('one').not.toMatchSemanticSimilarity('two', 0.8, { provider });
});
```

See [index.test.ts](https://github.com/promptfoo/promptfoo/blob/main/examples/integration-jest/index.test.ts) for rubric grading, error handling, and a live test with OpenAI embeddings and a model grader.

## Final setup

In the example directory, run either test runner.

```sh
npm test
npm run test:vitest
```

The [Jest script](https://github.com/promptfoo/promptfoo/blob/main/examples/integration-jest/package.json) enables Node.js VM modules. The Vitest configuration enables global test functions.

The default suite runs locally. To also send the sample texts to OpenAI, set `OPENAI_API_KEY` and `PROMPTFOO_RUN_LIVE_EXAMPLE_TESTS=1`. That test can incur charges.

<img src={JestExampleImage} alt="Sample Jest test output" />
