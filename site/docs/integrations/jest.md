---
sidebar_label: Jest & Vitest
description: Integrate LLM testing into Jest and Vitest workflows with custom matchers for semantic similarity, factuality checks, and automated prompt quality validation
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

import JestExampleImage from '../assets/jest-example.png';

# Testing prompts with Jest and Vitest

Use Promptfoo's assertion helpers in asynchronous Jest or Vitest matchers. Similarity checks send both strings to the configured embedding provider; rubric, factuality, and closed-QA checks send their inputs to a text grader. Configure those recipients explicitly and use synthetic values in tests that may write failures to CI logs. Vitest uses its own matcher typing; the TypeScript sample below shows Jest declarations.

## Prerequisites

Before you begin, make sure you have the following node packages installed:

- [jest](https://jestjs.io/docs/getting-started): `npm install --save-dev jest`
- [vitest](https://vitest.dev/guide/): `npm install --save-dev vitest`
- promptfoo: `npm install --save-dev promptfoo`

## Creating custom matchers

First, we'll create custom matchers:

- `toMatchSemanticSimilarity`: Compares two strings for semantic similarity.
- `toPassLLMRubric`: Checks if a string meets the specified LLM Rubric criteria.
- `toMatchFactuality`: Checks if a string meets the specified factuality criteria.
- `toMatchClosedQA`: Checks if a string meets the specified question-answering criteria.

Create a new file called `matchers.js` and add the following:

<Tabs>
  <TabItem value="Javascript" label="Javascript" default>

```javascript
import { assertions } from 'promptfoo';

const { matchesSimilarity, matchesLlmRubric, matchesFactuality, matchesClosedQa } = assertions;
const embeddingConfig = { provider: 'openai:embedding:text-embedding-3-small' };

export function installMatchers(expectBinding) {
  expectBinding.extend({
    async toMatchSemanticSimilarity(received, expected, threshold = 0.8) {
      const result =
        received === expected
          ? { pass: true, score: 1 }
          : await matchesSimilarity(expected, received, threshold, false, embeddingConfig);
      if (!result.pass && result.score === 0)
        throw new Error('Similarity failed or returned zero; verify the embedding service');
      const pass = received === expected || result.pass;
      if (pass) {
        return {
          message: () => `expected the strings not to meet the similarity threshold`,
          pass: true,
        };
      } else {
        return {
          message: () => `expected the strings to meet the similarity threshold`,
          pass: false,
        };
      }
    },

    async toPassLLMRubric(received, expected, gradingConfig) {
      const gradingResult = await matchesLlmRubric(expected, received, gradingConfig);
      if (gradingResult.metadata?.graderError) throw new Error('Rubric grader failed');
      if (gradingResult.pass) {
        return {
          message: () => `expected the output not to meet the rubric`,
          pass: true,
        };
      } else {
        return {
          message: () => `expected the output to meet the rubric`,
          pass: false,
        };
      }
    },

    async toMatchFactuality(received, input, expected, gradingConfig) {
      const gradingResult = await matchesFactuality(input, expected, received, gradingConfig);
      if (gradingResult.metadata?.graderError) throw new Error('Factuality grader failed');
      if (gradingResult.pass) {
        return {
          message: () => `expected the output not to meet the factuality criterion`,
          pass: true,
        };
      } else {
        return {
          message: () => `expected the output to meet the factuality criterion`,
          pass: false,
        };
      }
    },

    async toMatchClosedQA(received, input, expected, gradingConfig) {
      const gradingResult = await matchesClosedQa(input, expected, received, gradingConfig);
      if (gradingResult.metadata?.graderError) throw new Error('Closed-QA grader failed');
      if (gradingResult.pass) {
        return {
          message: () => `expected the output not to meet the closed-QA criterion`,
          pass: true,
        };
      } else {
        return {
          message: () => `expected the output to meet the closed-QA criterion`,
          pass: false,
        };
      }
    },
  });
}
```

  </TabItem>
  <TabItem value="Typescript" label="Typescript">

```typescript
import { assertions } from 'promptfoo';
import type { GradingConfig } from 'promptfoo';

const { matchesSimilarity, matchesLlmRubric } = assertions;
const embeddingConfig: GradingConfig = { provider: 'openai:embedding:text-embedding-3-small' };

declare global {
  namespace jest {
    interface Matchers<R> {
      toMatchSemanticSimilarity(expected: string, threshold?: number): R;
      toPassLLMRubric(expected: string, gradingConfig: GradingConfig): R;
    }
  }
}

export function installMatchers(expectBinding: typeof expect) {
  expectBinding.extend({
    async toMatchSemanticSimilarity(
      received: string,
      expected: string,
      threshold: number = 0.8,
    ): Promise<jest.CustomMatcherResult> {
      const result =
        received === expected
          ? { pass: true, score: 1 }
          : await matchesSimilarity(expected, received, threshold, false, embeddingConfig);
      if (!result.pass && result.score === 0)
        throw new Error('Similarity failed or returned zero; verify the embedding service');
      const pass = received === expected || result.pass;
      if (pass) {
        return {
          message: () => `expected the strings not to meet the similarity threshold`,
          pass: true,
        };
      } else {
        return {
          message: () => `expected the strings to meet the similarity threshold`,
          pass: false,
        };
      }
    },

    async toPassLLMRubric(
      received: string,
      expected: string,
      gradingConfig: GradingConfig,
    ): Promise<jest.CustomMatcherResult> {
      const gradingResult = await matchesLlmRubric(expected, received, gradingConfig);
      if (gradingResult.metadata?.graderError) throw new Error('Rubric grader failed');
      if (gradingResult.pass) {
        return {
          message: () => `expected the output not to meet the rubric`,
          pass: true,
        };
      } else {
        return {
          message: () => `expected the output to meet the rubric`,
          pass: false,
        };
      }
    },
  });
}
```

  </TabItem>
</Tabs>

## Writing tests

Create `index.test.js` with the tests below. The rubric matcher uses `openai:gpt-5.4-mini` as its grader, which selects Responses on OpenAI. To pin Chat Completions, set `gradingConfig.provider` to `openai:chat:gpt-5.4-mini`. See the [OpenAI migration guide](/docs/providers/openai/#migrating-older-configurations).

```javascript
import { describe, expect, test } from '@jest/globals';
import { installMatchers } from './matchers.js';

installMatchers(expect);

describe('matcher wiring', () => {
  test('identical synthetic strings need no embedding request', async () => {
    await expect('FIXTURE_OK').toMatchSemanticSimilarity('FIXTURE_OK');
  });

  test.skip('opt-in: sends both strings to the embedding provider', async () => {
    await expect('The quick brown fox').toMatchSemanticSimilarity('A fast brown fox');
  });

  test.skip('opt-in: sends the rubric and output to the text grader', async () => {
    await expect('FIXTURE_OK').toPassLLMRubric('Contains FIXTURE_OK', {
      provider: 'openai:chat:gpt-6-luna',
    });
  });
});
```

## Final setup

Add the following line to the `scripts` section in your `package.json`:

```json
{
  "type": "module",
  "scripts": { "test": "node --experimental-vm-modules node_modules/jest/bin/jest.js" }
}
```

Now, you can run the tests with the following command:

```sh
npm test
```

This runs the one local wiring control; the two hosted grader cases are skipped. To try Vitest instead, import `describe`, `expect`, and `test` from `vitest` in the test file and set the script to `vitest run`. Both runners pass their own `expect` binding to `installMatchers`. Remove `.skip` only for separately authorized hosted checks.

The configured OpenAI embedding and text graders require `OPENAI_API_KEY`. The zero-score similarity guard is conservative: a genuine zero similarity also stops the test, because the helper can return the same score for an embedding-service failure. Do not let `.not` turn that ambiguous result into a passing test.

<img src={JestExampleImage} />
