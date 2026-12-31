---
sidebar_label: Mocha/Chai
description: Add awaited Chai methods to Mocha tests using Promptfoo embedding and rubric helpers. Configure grading recipients and reject ambiguous service failures.
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Testing prompts with Mocha/Chai

Register asynchronous Chai methods with `Assertion.addMethod` and await them in Mocha tests. The examples use a hosted embedding provider and text grader, so both compared strings or grading inputs may leave the test runner. Use synthetic values and treat grading-service errors separately from a failed or negated assertion.

## Prerequisites

Before you begin, make sure you have the following node packages installed:

- [mocha](https://mochajs.org/#installation): `npm install --save-dev mocha`
- [chai](https://www.chaijs.com/guide/installation/): `npm install --save-dev chai`
- promptfoo: `npm install --save-dev promptfoo`

## Creating custom chai assertions

First, we'll create custom chai assertions:

- `toMatchSemanticSimilarity`: Compares two strings for semantic similarity.
- `toPassLLMRubric`: Checks if a string meets the specified LLM Rubric criteria.
- `toMatchFactuality`: Checks if a string meets the specified factuality criteria.
- `toMatchClosedQA`: Checks if a string meets the specified question-answering criteria.

Create a new file called `assertions.js` and add the following:

<Tabs>
  <TabItem value="Javascript" label="Javascript" default>

```javascript
import { Assertion } from 'chai';
import { assertions } from 'promptfoo';

const { matchesSimilarity, matchesLlmRubric, matchesFactuality, matchesClosedQa } = assertions;
const embeddingConfig = { provider: 'openai:embedding:text-embedding-3-small' };

Assertion.addMethod('toMatchSemanticSimilarity', async function (expected, threshold = 0.8) {
  const received = this._obj;
  const result =
    received === expected
      ? { pass: true, score: 1 }
      : await matchesSimilarity(expected, received, threshold, false, embeddingConfig);
  if (!result.pass && result.score === 0)
    throw new Error('Similarity failed or returned zero; verify the embedding service');
  const pass = received === expected || result.pass;

  this.assert(
    pass,
    `expected the strings to meet the similarity threshold`,
    `expected the strings not to meet the similarity threshold`,
    '[redacted]',
    '[redacted]',
    false,
  );
});

Assertion.addMethod('toPassLLMRubric', async function (expected, gradingConfig) {
  const received = this._obj;
  const gradingResult = await matchesLlmRubric(expected, received, gradingConfig);
  if (gradingResult.metadata?.graderError) throw new Error('Rubric grader failed');

  this.assert(
    gradingResult.pass,
    `expected the output to meet the rubric`,
    `expected the output not to meet the rubric`,
    '[redacted]',
    '[redacted]',
    false,
  );
});

Assertion.addMethod('toMatchFactuality', async function (input, expected, gradingConfig) {
  const received = this._obj;
  const gradingResult = await matchesFactuality(input, expected, received, gradingConfig);
  if (gradingResult.metadata?.graderError) throw new Error('Factuality grader failed');

  this.assert(
    gradingResult.pass,
    `expected the output to meet the factuality criterion`,
    `expected the output not to meet the factuality criterion`,
    '[redacted]',
    '[redacted]',
    false,
  );
});

Assertion.addMethod('toMatchClosedQA', async function (input, expected, gradingConfig) {
  const received = this._obj;
  const gradingResult = await matchesClosedQa(input, expected, received, gradingConfig);
  if (gradingResult.metadata?.graderError) throw new Error('Closed-QA grader failed');

  this.assert(
    gradingResult.pass,
    `expected the output to meet the closed-QA criterion`,
    `expected the output not to meet the closed-QA criterion`,
    '[redacted]',
    '[redacted]',
    false,
  );
});
```

  </TabItem>
  <TabItem value="Typescript" label="Typescript">

```typescript
import { Assertion } from 'chai';
import { assertions } from 'promptfoo';
import type { GradingConfig } from 'promptfoo';

const { matchesSimilarity, matchesLlmRubric } = assertions;
const embeddingConfig: GradingConfig = { provider: 'openai:embedding:text-embedding-3-small' };

Assertion.addMethod(
  'toMatchSemanticSimilarity',
  async function (this: Assertion, expected: string, threshold: number = 0.8) {
    const received = this._obj;
    const result =
      received === expected
        ? { pass: true, score: 1 }
        : await matchesSimilarity(expected, received, threshold, false, embeddingConfig);
    if (!result.pass && result.score === 0)
      throw new Error('Similarity failed or returned zero; verify the embedding service');
    const pass = received === expected || result.pass;

    this.assert(
      pass,
      `expected the strings to meet the similarity threshold`,
      `expected the strings not to meet the similarity threshold`,
      '[redacted]',
      '[redacted]',
      false,
    );
  },
);

Assertion.addMethod(
  'toPassLLMRubric',
  async function (this: Assertion, expected: string, gradingConfig: GradingConfig) {
    const received = this._obj;
    const gradingResult = await matchesLlmRubric(expected, received, gradingConfig);
    if (gradingResult.metadata?.graderError) throw new Error('Rubric grader failed');

    this.assert(
      gradingResult.pass,
      `expected the output to meet the rubric`,
      `expected the output not to meet the rubric`,
      '[redacted]',
      '[redacted]',
      false,
    );
  },
);
```

  </TabItem>
</Tabs>

## Writing tests

Create `index.test.js` with the tests below. The rubric matcher uses `openai:gpt-5.4-mini` as its grader, which selects Responses on OpenAI. To pin Chat Completions, set `gradingConfig.provider` to `openai:chat:gpt-5.4-mini`. See the [OpenAI migration guide](/docs/providers/openai/#migrating-older-configurations).

```javascript
import { expect } from 'chai';
import './assertions.js';

const gradingConfig = {
  provider: 'openai:chat:gpt-6-luna',
};

describe('semantic similarity tests', () => {
  it('should pass when strings are semantically similar', async () => {
    await expect('The quick brown fox').toMatchSemanticSimilarity('A fast brown fox');
  });

  it('should fail when strings are not semantically similar', async () => {
    await expect('The quick brown fox').not.toMatchSemanticSimilarity('The weather is nice today');
  });

  it('should pass when strings are semantically similar with custom threshold', async () => {
    await expect('The quick brown fox').toMatchSemanticSimilarity('A fast brown fox', 0.7);
  });

  it('should fail when strings are not semantically similar with custom threshold', async () => {
    await expect('The quick brown fox').not.toMatchSemanticSimilarity(
      'The weather is nice today',
      0.9,
    );
  });
});

describe('LLM evaluation tests', () => {
  it('should pass when strings meet the LLM Rubric criteria', async () => {
    await expect('Four score and seven years ago').toPassLLMRubric(
      'Contains part of a famous speech',
      gradingConfig,
    );
  });

  it('should fail when strings do not meet the LLM Rubric criteria', async () => {
    await expect('It is time to do laundry').not.toPassLLMRubric(
      'Contains part of a famous speech',
      gradingConfig,
    );
  });
});
```

## Final setup

Add the following line to the `scripts` section in your `package.json`:

```json
{ "type": "module", "scripts": { "test": "mocha index.test.js" } }
```

Now, you can run the tests with the following command:

```sh
npm test
```

This will execute the tests and display the results in the terminal.

The configured OpenAI embedding and text graders require `OPENAI_API_KEY`. The zero-score similarity guard is conservative: a genuine zero similarity also stops the test, because the helper can return the same score for an embedding-service failure. Do not let `.not` turn that ambiguous result into a passing test.
