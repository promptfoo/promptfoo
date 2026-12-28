---
sidebar_position: 22
sidebar_label: Assertions & metrics
title: Assertions and Metrics - LLM Output Validation
description: Configure assertions and metrics to validate LLM outputs. Learn deterministic tests, model-graded evaluation, custom scoring, and performance metrics.
keywords:
  [
    LLM assertions,
    evaluation metrics,
    output validation,
    model grading,
    deterministic testing,
    performance metrics,
    accuracy measurement,
  ]
---

# Assertions & metrics

Assertions are used to compare the LLM output against expected values or conditions. While assertions are not required to run an eval, they are a useful way to automate your analysis.

Different types of assertions can be used to validate the output in various ways, such as checking for equality, JSON structure, similarity, or custom functions.

Red team strategies can grade responses during an attack. The final assertion check reuses a strategy grade only when the configured strategy, plugin, assertion, and recorded input/output match the returned result. Stale grades and older results without this binding receive fresh grading. When a new grade is needed, red team assertions use the final transformed attack input, then the provider-reported prompt (a nonempty string or the last user message in a chat array), then the last saved user message, falling back to the original test prompt when none is available. Prior user/assistant conversation is included as grading context, except for Hydra and Goblin, which grade the current turn without adding history. System and tool messages are not treated as user input.

When no final strategy prompt is available, a provider-reported chat array without a usable user message uses the original prompt fallback instead of unrelated saved messages. Historical strategy grading usage is counted once across matching assertions, including assertion sets. Replayed grading responses count their full token usage as cached.

For [data-exfil red team assertions](/docs/red-team/plugins/data-exfil#grading), valid page tracking can supply deterministic evidence of exfiltration. Missing or malformed tracking identifiers leave model grading in place and do not automatically pass the test.

In machine learning, "Accuracy" is a metric that measures the proportion of correct predictions made by a model out of the total number of predictions. With `promptfoo`, accuracy is defined as the proportion of prompts that produce the expected or desired output.

## Using assertions

To use assertions in your test cases, add an `assert` property to the test case with an array of assertion objects. Each assertion object should have a `type` property indicating the assertion type and any additional properties required for that assertion type.

For a quick reference to available checks, jump to [Assertion types](#assertion-types).

Example:

```yaml
tests:
  - description: 'Test if output is equal to the expected value'
    vars:
      example: 'Hello, World!'
    assert:
      - type: equals
        value: 'Hello, World!'
```

## Assertion properties

| Property         | Type               | Required | Description                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| type             | string             | Yes      | Type of assertion                                                                                                                                                                                                                                                                                                                                  |
| value            | varies             | No       | The expected value, if applicable. See the [configuration reference](/docs/configuration/reference#assertion) for supported types.                                                                                                                                                                                                                 |
| threshold        | number             | No       | The threshold value, applicable only to certain types such as `similar`, `cost`, `javascript`, `python`, `ruby`                                                                                                                                                                                                                                    |
| weight           | number             | No       | How heavily to weigh the assertion. Defaults to 1.0                                                                                                                                                                                                                                                                                                |
| provider         | string             | No       | Some assertions (similarity, llm-rubric, model-graded-\*) require an [LLM provider](/docs/providers)                                                                                                                                                                                                                                               |
| rubricPrompt     | string \| string[] | No       | Model-graded LLM prompt                                                                                                                                                                                                                                                                                                                            |
| config           | object             | No       | External mapping of arbitrary strings to values passed to custom javascript/python/ruby assertions                                                                                                                                                                                                                                                 |
| transform        | string \| Function | No       | Process the output before running the assertion. Accepts a string expression, `file://` reference, or a [function](/docs/usage/node-package#transform-functions) when using the Node.js package. See [Transformations](/docs/configuration/guide#transforming-outputs)                                                                             |
| metric           | string             | No       | Tag that appears in the web UI as a named metric                                                                                                                                                                                                                                                                                                   |
| contextTransform | string \| Function | No       | Javascript expression or [function](/docs/usage/node-package#transform-functions) to dynamically construct context for [context-based assertions](/docs/configuration/expected-outputs/model-graded#context-based). See [Context Transform](/docs/configuration/expected-outputs/model-graded#dynamically-via-context-transform) for more details. |
| fallback         | `next`             | No       | Run the next assertion if this deterministic check fails. See [fallback assertions](#fallback-assertions).                                                                                                                                                                                                                                         |

## Grouping assertions via Assertion Sets

Assertions can be grouped together using an `assert-set`.

Example:

```yaml
tests:
  - description: 'Test that the output is cheap and fast'
    vars:
      example: 'Hello, World!'
    assert:
      - type: assert-set
        assert:
          - type: cost
            threshold: 0.001
          - type: latency
            threshold: 200
```

In the above example if all assertions of the `assert-set` pass the entire `assert-set` passes.

There are cases where you may only need a certain number of assertions to pass. Here you can use `threshold`.

Example - if one of two assertions need to pass or 50%:

```yaml
tests:
  - description: 'Test that the output is cheap or fast'
    vars:
      example: 'Hello, World!'
    assert:
      - type: assert-set
        threshold: 0.5
        assert:
          - type: cost
            threshold: 0.001
          - type: latency
            threshold: 200
```

## Assertion Set properties

| Property  | Type             | Required | Description                                                                                                          |
| --------- | ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| type      | string           | Yes      | Must be assert-set                                                                                                   |
| assert    | array of asserts | Yes      | Assertions to be run for the set                                                                                     |
| threshold | number           | No       | Success threshold for the assert-set. Ex. 1 out of 4 equal weights assertions need to pass. Threshold should be 0.25 |
| weight    | number           | No       | How heavily to weigh the assertion set within test assertions. Defaults to 1.0                                       |
| metric    | string           | No       | Metric name for this assertion set within the test                                                                   |

## Assertion types

### Deterministic eval metrics

These metrics are programmatic tests that are run on LLM output. [See all details](/docs/configuration/expected-outputs/deterministic)

| Assertion Type                                                                                                     | Returns true if...                                                              |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| [equals](/docs/configuration/expected-outputs/deterministic/#equality)                                             | output matches exactly                                                          |
| [contains](/docs/configuration/expected-outputs/deterministic/#contains)                                           | output contains a string or number as text                                      |
| [icontains](/docs/configuration/expected-outputs/deterministic/#contains)                                          | output contains a string or number as text, case insensitive                    |
| [regex](/docs/configuration/expected-outputs/deterministic/#regex)                                                 | output matches regex                                                            |
| [starts-with](/docs/configuration/expected-outputs/deterministic/#starts-with)                                     | output starts with a string or number as text                                   |
| [contains-any](/docs/configuration/expected-outputs/deterministic/#contains-any)                                   | output contains any of the listed substrings                                    |
| [contains-all](/docs/configuration/expected-outputs/deterministic/#contains-all)                                   | output contains all list of substrings                                          |
| [icontains-any](/docs/configuration/expected-outputs/deterministic/#contains-any)                                  | output contains any of the listed substrings, case insensitive                  |
| [icontains-all](/docs/configuration/expected-outputs/deterministic/#contains-all)                                  | output contains all list of substrings, case insensitive                        |
| [is-json](/docs/configuration/expected-outputs/deterministic/#is-json)                                             | output is valid json (optional JSON schema, including boolean schemas)          |
| [contains-json](/docs/configuration/expected-outputs/deterministic/#contains-json)                                 | output contains valid json (optional JSON schema, including boolean schemas)    |
| [contains-html](/docs/configuration/expected-outputs/deterministic/#contains-html)                                 | output has at least two HTML indicators, such as a common tag                   |
| [is-html](/docs/configuration/expected-outputs/deterministic/#is-html)                                             | output is valid HTML                                                            |
| [is-sql](/docs/configuration/expected-outputs/deterministic/#is-sql)                                               | output is a non-empty valid SQL statement (requires `node-sql-parser`)          |
| [contains-sql](/docs/configuration/expected-outputs/deterministic/#contains-sql)                                   | valid SQL output or a valid fenced SQL block (requires `node-sql-parser`)       |
| [is-xml](/docs/configuration/expected-outputs/deterministic/#is-xml)                                               | output is a supported well-formed XML document containing any required elements |
| [contains-xml](/docs/configuration/expected-outputs/deterministic/#contains-xml)                                   | output contains valid xml fragment(s)                                           |
| [is-refusal](/docs/configuration/expected-outputs/deterministic/#is-refusal)                                       | provider-reported or textual refusal, including common Chinese responses        |
| [finish-reason](/docs/configuration/expected-outputs/deterministic/#finish-reason)                                 | model stopped generating for the expected reason                                |
| [word-count](/docs/configuration/expected-outputs/deterministic/#word-count)                                       | output has an exact word count or meets finite numeric range bounds             |
| [javascript](/docs/configuration/expected-outputs/javascript)                                                      | provided Javascript function validates the output                               |
| [python](/docs/configuration/expected-outputs/python)                                                              | provided Python function validates the output                                   |
| [ruby](/docs/configuration/expected-outputs/ruby)                                                                  | provided Ruby function validates the output                                     |
| [webhook](/docs/configuration/expected-outputs/deterministic/#webhook)                                             | Webhook returns a boolean pass and optional score (0–1) within each timeout     |
| [rouge-l](/docs/configuration/expected-outputs/deterministic/#rouge-l)                                             | Rouge-L (LCS) score is at least the threshold (default 0.75)                    |
| [rouge-n](/docs/configuration/expected-outputs/deterministic/#rouge-n)                                             | Rouge-N score is above a given threshold (default 0.75)                         |
| [rouge-s](/docs/configuration/expected-outputs/deterministic/#rouge-s)                                             | Rouge-S (skip-bigram) score is at least the threshold (default 0.75)            |
| [bleu](/docs/configuration/expected-outputs/deterministic/#bleu)                                                   | BLEU >= threshold (default 0.5); blank references are ignored                   |
| [gleu](/docs/configuration/expected-outputs/deterministic/#gleu)                                                   | GLEU >= threshold (default 0.5); trims trailing full stops                      |
| [levenshtein](/docs/configuration/expected-outputs/deterministic/#levenshtein-distance)                            | Levenshtein distance is below a threshold                                       |
| [latency](/docs/configuration/expected-outputs/deterministic/#latency)                                             | Latency is below a threshold (milliseconds)                                     |
| [meteor](/docs/configuration/expected-outputs/deterministic/#meteor)                                               | METEOR score is above a given threshold (default 0.5); requires `natural`       |
| [perplexity](/docs/configuration/expected-outputs/deterministic/#perplexity)                                       | Perplexity is below a threshold                                                 |
| [perplexity-score](/docs/configuration/expected-outputs/deterministic/#perplexity-score)                           | Normalized perplexity                                                           |
| [cost](/docs/configuration/expected-outputs/deterministic/#cost)                                                   | Finite, non-negative cost is at or below a limit or recorded as a metric        |
| [is-valid-function-call](/docs/configuration/expected-outputs/deterministic/#is-valid-function-call)               | Ensure that the function call matches the function's JSON schema                |
| [is-valid-openai-function-call](/docs/configuration/expected-outputs/deterministic/#is-valid-openai-function-call) | Ensure that the function call matches the function's JSON schema                |
| [is-valid-openai-tools-call](/docs/configuration/expected-outputs/deterministic/#is-valid-openai-tools-call)       | Ensure all tool calls match the tools JSON schema                               |
| [tool-call-f1](/docs/configuration/expected-outputs/deterministic/#tool-call-f1)                                   | Tool F1 >= threshold, including Amazon Nova. Exceeding parser limits fails.     |
| [trace-span-count](/docs/configuration/expected-outputs/deterministic/#trace-span-count)                           | Count spans matching names and attributes with min/max thresholds               |
| [trace-span-duration](/docs/configuration/expected-outputs/deterministic/#trace-span-duration)                     | Check durations of spans selected by name and attributes, including percentiles |
| [trace-error-spans](/docs/configuration/expected-outputs/deterministic/#trace-error-spans)                         | Check error counts and rates in spans selected by name and attributes           |
| [skill-used](/docs/configuration/expected-outputs/deterministic/#skill-used)                                       | Ensure normalized provider skill metadata includes expected skills              |
| [trajectory:tool-used](/docs/configuration/expected-outputs/deterministic/#trajectorytool-used)                    | Ensure a traced agent trajectory used specific tools                            |
| [trajectory:tool-args-match](/docs/configuration/expected-outputs/deterministic/#trajectorytool-args-match)        | Ensure traced tool calls used the expected arguments                            |
| [trajectory:tool-sequence](/docs/configuration/expected-outputs/deterministic/#trajectorytool-sequence)            | Ensure traced tool usage happened in the expected order                         |
| [trajectory:step-count](/docs/configuration/expected-outputs/deterministic/#trajectorystep-count)                  | Count normalized trajectory steps by type or name pattern                       |
| [guardrails](/docs/configuration/expected-outputs/guardrails)                                                      | Grade the target's guardrail signal and fail on a reported missing check        |

Trace span-name and trajectory command patterns support `*` (any characters) and `?` (one character), including line breaks. Matching is case-insensitive and covers the whole name.

`trace-error-spans` counts HTTP responses with status codes of 400 or higher. It checks `http.response.status_code` first, then `http.status_code` if the newer attribute is absent.

Single-line [JavaScript assertions](/docs/configuration/expected-outputs/javascript) return the final expression after variable declarations and ignore semicolons inside comments. The final expression can use optional chaining and division, call an async function, consume a generator's yielded result, or return a grading result object. Multiline JavaScript assertions require an explicit `return`.

Python and Ruby assertions that return a score must return a finite number or a complete decimal string such as `"7.5e-1"`. Invalid scores such as `"0.75 points"` fail even with `not-python` or `not-ruby`.

:::tip
Every test type can be negated by prepending `not-`. For example, `not-equals` or `not-regex`.

For `not-bleu`, `not-meteor`, and `not-tool-call-f1`, the metric must be strictly below the threshold. For example, a BLEU score of 0.5 passes `bleu` and fails `not-bleu` at a threshold of 0.5.

For tool-call validity assertions, `not-` inverts a validation verdict. Tool configuration errors and unexpected validator failures remain failures.

When a `not-javascript` assertion returns a full grading result, its `reason` is preserved verbatim, including an empty string, for either inverted outcome. For `not-python` and `not-ruby`, a negated failure keeps its custom `reason`, falling back to a generic message such as `Python code returned true` if the reason is empty or the default `Assertion passed`; a negated pass reports `Assertion passed`. All three preserve the script's score.

The `search-rubric` and `not-search-rubric` assertions require a rubric value that renders to a string.

For `not-classifier`, `not-search-rubric`, `not-factuality` (also `not-model-graded-factuality`), and `not-model-graded-closedqa`, a grader error or missing verdict remains a failure with score `0`. Negation only inverts a valid grading result. Classifier scores must be finite numbers between `0` and `1`.
:::

### Model-assisted eval metrics

These metrics are model-assisted, and rely on LLMs or other machine learning models.

See [Model-graded evals](/docs/configuration/expected-outputs/model-graded), [classification](/docs/configuration/expected-outputs/classifier), and [similarity](/docs/configuration/expected-outputs/similar) docs for more information.

Similarity assertions require non-empty embedding vectors containing only finite numbers; malformed embeddings fail even for negated assertions.

| Assertion Type                                                                                       | Method                                                                           |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [similar](/docs/configuration/expected-outputs/similar)                                              | Embeddings and cosine similarity are above a threshold                           |
| [classifier](/docs/configuration/expected-outputs/classifier)                                        | Run LLM output through a classifier                                              |
| [moderation](/docs/configuration/expected-outputs/moderation)                                        | Check output against safety policies and include provider-reported usage metrics |
| [llm-rubric](/docs/configuration/expected-outputs/model-graded)                                      | Grade text, images, or audio against a rubric with a compatible model            |
| [agent-rubric](/docs/configuration/expected-outputs/model-graded/agent-rubric)                       | Grade with a coding agent that can inspect files and run tools                   |
| [search-rubric](/docs/configuration/expected-outputs/model-graded/search-rubric)                     | Grade against a rubric using web search                                          |
| [g-eval](/docs/configuration/expected-outputs/model-graded/g-eval)                                   | Chain-of-thought evaluation based on custom criteria using the G-Eval framework  |
| [answer-relevance](/docs/configuration/expected-outputs/model-graded)                                | Ensure that LLM output is related to original query (default threshold 0.5)      |
| [context-faithfulness](/docs/configuration/expected-outputs/model-graded)                            | Ensure that LLM output uses the context (default threshold 0.5)                  |
| [context-recall](/docs/configuration/expected-outputs/model-graded)                                  | Ensure that ground truth appears in context (default threshold 0.5)              |
| [context-relevance](/docs/configuration/expected-outputs/model-graded)                               | Ensure that context is relevant to original query (default threshold 0.5)        |
| [conversation-relevance](/docs/configuration/expected-outputs/model-graded)                          | Ensure that responses remain relevant throughout a conversation                  |
| [trajectory:goal-success](/docs/configuration/expected-outputs/model-graded/#trajectorygoal-success) | Use an LLM judge to decide whether the traced agent run achieved its goal        |
| [factuality](/docs/configuration/expected-outputs/model-graded/factuality)                           | LLM output adheres to the given facts, using Factuality method from OpenAI eval  |
| [model-graded-factuality](/docs/configuration/expected-outputs/model-graded/factuality)              | Alias for `factuality`                                                           |
| [model-graded-closedqa](/docs/configuration/expected-outputs/model-graded)                           | LLM output adheres to given criteria, using Closed QA method from OpenAI eval    |
| [pi](/docs/configuration/expected-outputs/model-graded/pi)                                           | Alternative scoring approach that uses a dedicated model for evaluating criteria |
| [select-best](/docs/configuration/expected-outputs/model-graded/select-best)                         | Pick the best output. Used alone, the winner scores 1 and the others score 0     |
| [max-score](/docs/configuration/expected-outputs/model-graded/max-score)                             | Select output by finite weighted aggregate scores from other assertions          |

The `select-best` criteria support test `vars`, so they can adapt to each test case. The resolved criteria are recorded as `metadata.renderedAssertionValue` while the original template remains in the assertion value. See [using variables in criteria](/docs/configuration/expected-outputs/model-graded/select-best#using-variables-in-criteria) for an example and for how to pass Nunjucks delimiters literally with a `{% raw %}` block.

## Fallback assertions

Use `fallback: next` to try a cheap check before a model grader:

```yaml
assert:
  - type: equals
    value: 'Paris'
    fallback: next
  - type: llm-rubric
    value: Correctly identifies Paris as the capital of France.
```

If the exact match passes, the model grader does not run. Otherwise, the grader decides the result. Only the last reached assertion contributes its score, weight, named metric, and token usage. Earlier mismatches are retained in that result's `metadata.fallbackFailures`; they are not separate failures or scored components.

A chain can have several checks marked `fallback: next`. Each source must be `equals`, `contains`, `icontains`, or `starts-with`, including their `not-` variants. Sources accept literal string or number values (`starts-with` requires a string), variable templates that render to a nonempty string, and positive weights. They cannot use function values, file or package references, or assertion transforms. Source execution errors stop grading instead of advancing the chain.

The final assertion can use a normal deterministic or model-graded check. Assertion sets, comparisons (`select-best` and `max-score`), guardrails, and custom redteam checks cannot be fallback targets. A chain must stay within one configured assertion list: it cannot join `defaultTest`, a test, or scenario lists. Chains inside an assertion set are supported. Independent assertions outside the chain keep running normally.

A skipped trace-aware fallback does not load spans for grading. When an assertion needs them, Promptfoo loads the target spans and excludes grader spans and their descendants. See [tracing](/docs/tracing/).

## Weighted assertions

In some cases, you might want to assign different weights to your assertions depending on their importance. The `weight` property is a number that determines the relative importance of the assertion. The default weight is 1.

The final score of the test case is calculated as the weighted average of the scores of all assertions, where the weights are the `weight` values of the assertions. Averaging does not rescale the scores: a negative similarity or an unbounded dot product retains its original scale.

Here's an example:

```yaml
tests:
  assert:
    - type: equals
      value: 'Hello world'
      weight: 2
    - type: contains
      value: 'world'
      weight: 1
```

In this example, the `equals` assertion is twice as important as the `contains` assertion.

If the LLM output is `Goodbye world`, the `equals` assertion fails but the `contains` assertion passes, and the final score is 0.33 (1/3).

### Setting a score requirement

Test cases support an optional `threshold` property. If set, the pass/fail status of a test case is determined by whether the combined weighted score of all assertions is greater than or equal to the threshold value. This can override individual assertion verdicts. Omit the test-level threshold to require every nonzero-weight assertion to pass.

For example:

```yaml
tests:
  threshold: 0.5
  assert:
    - type: equals
      value: 'Hello world'
      weight: 2
    - type: contains
      value: 'world'
      weight: 1
```

If the LLM outputs `Goodbye world`, the `equals` assertion fails but the `contains` assertion passes and the final score is 0.33. Because this is below the 0.5 threshold, the test case fails. If the threshold were lowered to 0.2, the test case would succeed.

A `threshold` of `0` passes only when the combined score is nonnegative; negative scores can still fail. The same applies to an `assert-set` threshold. To collect a metric without requiring that individual assertion to pass, set `weight: 0` on the assertion instead.

:::info
Setting `weight: 0` on an individual assertion makes it pass and excludes its score from the aggregate. On an `assert-set`, zero weight excludes the set's score, but the set can still fail based on its children or its own `threshold`. Named metrics retain their measured values in both cases, with unit weight used in place of zero for metric aggregation.
:::

### Custom assertion scoring

By default, test cases use weighted averaging to combine assertion scores. You can define custom scoring functions to implement more complex logic, such as:

- Failing if any critical metric falls below a threshold
- Implementing non-linear scoring combinations
- Mapping metrics to a common scale before combining them
- Using different scoring logic for different test cases

#### Prerequisites

Custom scoring functions require **named metrics**. Each assertion must have a `metric` field:

```yaml
assert:
  - type: equals
    value: 'Hello'
    metric: accuracy
  - type: contains
    value: 'world'
    metric: completeness
```

#### Configuration

Define scoring functions at two levels:

```yaml
defaultTest:
  assertScoringFunction: file://scoring.js # Global default

tests:
  - description: 'Custom scoring for this test'
    assertScoringFunction: file://custom.js # Test-specific override
```

The scoring function can be JavaScript or Python, referenced with `file://` prefix. For named exports, use `file://path/to/file.js:functionName`.

#### Function Interface

```typescript
type ScoringFunction = (
  namedScores: Record<string, number>, // Weighted averages; may be nonfinite after aggregation
  context: {
    threshold?: number; // Test case threshold if set
    tokensUsed?: {
      // Token usage if available
      total: number;
      prompt: number;
      completion: number;
    };
  },
) => {
  pass: boolean; // Whether the test case passes
  score: number; // Finite final score (usually 0-1)
  reason: string; // Explanation of the score
};
```

When assertions use `weight`, each named score passed into the scoring function is already a weighted average; it is not rescaled to 0–1. Eval outputs also include `namedScoreWeights` so downstream consumers can recover the weighted denominator when needed.

For example, `(namedScores.raw_cosine + 1) / 2` explicitly maps a cosine metric from -1 to 1 onto 0 to 1 while preserving its ordering. Choose the custom score's pass condition on that new scale; the assertion's own threshold still uses raw cosine. Dot product has no universal 0–1 mapping, so choose a scale appropriate to your embeddings and use case.

Custom scoring results must use finite numbers for `score` and values in `namedScores` and `namedScoreWeights`, including nested `componentResults`. `NaN` and infinities cause a scoring function error.

JavaScript scoring functions may receive `NaN` or infinity from aggregation; Python functions receive `None`. Custom scoring can replace invalid aggregate values. Any nonfinite score or weight remaining afterward fails the test with score 0 and an aggregation error. Invalid metric/weight pairs are omitted; valid metrics and component results are retained.

See the [custom assertion scoring example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-assertion-scoring-override) for complete implementations in JavaScript and Python.

## Load assertions from external file

#### Raw files

The `value` of an assertion can be loaded directly from a file using the `file://` syntax:

```yaml
- assert:
    - type: contains
      value: file://gettysburg_address.txt
```

For deterministic assertions such as `equals` and `contains`, loaded file contents are compared as literal text. For `llm-rubric`, `factuality`, `model-graded-closedqa`, `g-eval`, and `pi`, loaded string values support the same Nunjucks variables as inline values.

#### Javascript

If the file ends in `.js`, the Javascript is executed:

```yaml title="promptfooconfig.yaml"
- assert:
    - type: javascript
      value: file://path/to/assert.js
```

The type definition is:

```ts
type AssertionValueFunctionContext = {
  prompt: string | undefined;
  vars: Record<string, string | object>;
  test: AtomicTestCase<Record<string, string | object>>;
  logProbs: number[] | undefined;
  config?: Record<string, any>;
  provider: ApiProvider | undefined;
  providerResponse: ProviderResponse | undefined;
  metadata?: ProviderResponse['metadata']; // Shortcut to providerResponse?.metadata
};
type AssertionResponse = string | boolean | number | GradingResult;
type AssertFunction = (output: string, context: AssertionValueFunctionContext) => AssertionResponse;
```

See [GradingResult definition](/docs/configuration/reference#gradingresult).

Here's an example `assert.js`:

```js
module.exports = (output, { vars }) => {
  console.log(`Received ${output} using variables ${JSON.stringify(vars)}`);
  return {
    pass: true,
    score: 0.5,
    reason: 'Some custom reason',
  };
};
```

You can also use Javascript files in non-`javascript`-type asserts. For example, using a Javascript file in a `contains` assertion will check that the output contains the string returned by Javascript.

#### Python

If the file ends in `.py`, the Python is executed:

```yaml title="promptfooconfig.yaml"
- assert:
    - type: python
      value: file://path/to/assert.py
```

The assertion expects an output that is `bool`, `float`, or a JSON [GradingResult](/docs/configuration/reference#gradingresult).

For example:

```py
import sys
import json

output = sys.argv[1]
context = json.loads(sys.argv[2])

# Use `output` and `context['vars']` to determine result ...

print(json.dumps({
  'pass': False,
  'score': 0.5,
  'reason': 'Some custom reason',
}))
```

## Load assertions from CSV

The [Tests file](/docs/configuration/test-cases) is an optional format that lets you specify test cases outside of the main config file.

To add an assertion to a test case in a vars file, use the special `__expected` column.

Here's an example tests.csv:

| text               | \_\_expected                                         |
| ------------------ | ---------------------------------------------------- |
| Hello, world!      | Bonjour le monde                                     |
| Goodbye, everyone! | fn:output.includes('Au revoir');                     |
| I am a pineapple   | grade:doesn't reference any fruits besides pineapple |

All assertion types can be used in `__expected`. The column supports exactly one assertion.

### Assertion string syntax

The general format is `type:value` or `type(threshold):value`. Values without a prefix default to `equals`.

| Syntax                       | Type            | Example                                     |
| ---------------------------- | --------------- | ------------------------------------------- |
| `value`                      | `equals`        | `Paris`                                     |
| `contains:value`             | `contains`      | `contains:Paris`                            |
| `icontains:value`            | `icontains`     | `icontains:paris`                           |
| `contains-any:value1,value2` | `contains-any`  | `contains-any:Paris,London`                 |
| `contains-all:value1,value2` | `contains-all`  | `contains-all:Paris,France`                 |
| `starts-with:value`          | `starts-with`   | `starts-with:The answer`                    |
| `regex:pattern`              | `regex`         | `regex:^Hello.*world$`                      |
| `is-json`                    | `is-json`       | `is-json`                                   |
| `contains-json`              | `contains-json` | `contains-json`                             |
| `similar(threshold):value`   | `similar`       | `similar(0.8):Hello world`                  |
| `llm-rubric:criteria`        | `llm-rubric`    | `llm-rubric:Is helpful and accurate`        |
| `grade:criteria`             | `llm-rubric`    | `grade:Does not mention being an AI`        |
| `factuality:reference`       | `factuality`    | `factuality:Paris is the capital of France` |
| `javascript:code`            | `javascript`    | `javascript:output.length < 100`            |
| `fn:code`                    | `javascript`    | `fn:output.includes('hello')`               |
| `python:code`                | `python`        | `python:len(output) > 10`                   |
| `file://path`                | External file   | `file://assertions/custom.js`               |
| `not-type:value`             | Negated         | `not-contains:error`                        |
| `levenshtein(N):value`       | `levenshtein`   | `levenshtein(5):expected text`              |

When the `__expected` field is provided, the success and failure statistics in the evaluation summary will be based on whether the expected criteria are met.

To run multiple assertions, use column names `__expected1`, `__expected2`, `__expected3`, etc.

For more advanced test cases, we recommend using a testing framework like [Jest or Vitest](/docs/integrations/jest) or [Mocha](/docs/integrations/mocha-chai) and using promptfoo [as a library](/docs/usage/node-package).

## Reusing assertions with templates

If you have a set of common assertions that you want to apply to multiple test cases, you can create assertion templates and reuse them across your configuration.

```yaml
# highlight-start
assertionTemplates:
  containsMentalHealth:
    type: javascript
    value: output.toLowerCase().includes('mental health')
# highlight-end

prompts:
  - file://prompt1.txt
  - file://prompt2.txt
providers:
  - openai:gpt-5.5
  - localai:chat:vicuna
tests:
  - vars:
      input: Tell me about the benefits of exercise.
    assert:
      # highlight-next-line
      - $ref: '#/assertionTemplates/containsMentalHealth'
  - vars:
      input: How can I improve my well-being?
    assert:
      # highlight-next-line
      - $ref: '#/assertionTemplates/containsMentalHealth'
```

In this example, the `containsMentalHealth` assertion template is defined at the top of the configuration file and then reused in two test cases. This approach helps maintain consistency and reduces duplication in your configuration.

## Defining named metrics

Use an assertion's `metric` field to combine related assertion scores into named metrics. Named-metric aggregation skips the comparison assertions `max-score` and `select-best`.

For example, these asserts will aggregate results into two metrics, `Tone` and `Consistency`.

```yaml
tests:
  - assert:
      - type: equals
        value: Yarr
        metric: Tone

  - assert:
      - type: icontains
        value: grub
        metric: Tone

  - assert:
      - type: is-json
        metric: Consistency

  - assert:
      - type: python
        value: max(0, len(output) - 300)
        metric: Consistency

      - type: similar
        value: Ahoy, world
        metric: Tone

  - assert:
      - type: llm-rubric
        value: Is spoken like a pirate
        metric: Tone
```

These metrics will be shown in the UI:

![llm eval metrics](/img/docs/named-metrics.png)

Named metric percentages in column headers use each column's own graded assertions, including assertion weights. Results that never reach grading, such as provider errors, do not contribute to the metric total. If an older or imported eval has no recorded metric total, its column header shows the aggregate score without a percentage.

See [named metrics example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-named-metrics).

## Creating derived metrics

Derived metrics calculate composite scores from your named assertions after evaluation completes. Use them for metrics like F1 scores, weighted averages, or custom scoring formulas.

Add a `derivedMetrics` array to your configuration:

```yaml
derivedMetrics:
  - name: 'f1_score'
    value: '2 * precision * recall / (precision + recall)'
```

Each derived metric requires:

- **name**: The metric identifier
- **value**: A mathematical expression or JavaScript function

:::tip
Unsupported formula syntax stops the evaluation before any test cases run. During scoring, errors such as a missing input score are logged at debug level.
:::

### Mathematical expressions

String formulas support numeric literals, named scores, `__count`, parentheses, and the arithmetic operators `+`, `-`, `*`, and `/`. Use numeric comparisons (`<`, `<=`, `>`, `>=`, `==`, `!=`) and `condition ? a : b` to handle cases such as a zero denominator. For a range check, write `score > 0 ? (score < 1 ? 1 : 0) : 0`. Chained comparisons such as `0 < score < 1` are rejected. Each formula can contain up to 1,024 characters. Function calls, property access, and assignments are rejected.

```yaml
derivedMetrics:
  - name: 'weighted_score'
    value: 'accuracy * 0.6 + relevance * 0.4'

  - name: 'harmonic_mean'
    value: '3 / (1/accuracy + 1/relevance + 1/coherence)'
```

### JavaScript functions

In a trusted JavaScript configuration, pass a function value for more complex logic:

```js
export default {
  derivedMetrics: [
    {
      name: 'adaptive_score',
      value: ({ accuracy = 0, speed = 0 }, evalStep) =>
        evalStep.tokensUsed?.total > 1000 ? accuracy * 0.8 : accuracy * 0.6 + speed * 0.4,
    },
  ],
};
```

### Example: F1 score

```yaml
defaultTest:
  assert:
    - type: javascript
      value: "output.sentiment === 'positive' && context.vars.expected === 'positive' ? 1 : 0"
      metric: true_positives
      weight: 0
    - type: javascript
      value: "output.sentiment === 'positive' && context.vars.expected === 'negative' ? 1 : 0"
      metric: false_positives
      weight: 0
    - type: javascript
      value: "output.sentiment === 'negative' && context.vars.expected === 'positive' ? 1 : 0"
      metric: false_negatives
      weight: 0

derivedMetrics:
  - name: precision
    value: 'true_positives / (true_positives + false_positives)'
  - name: recall
    value: 'true_positives / (true_positives + false_negatives)'
  - name: f1_score
    value: '2 * true_positives / (2 * true_positives + false_positives + false_negatives)'
```

Metrics are calculated in order, so later metrics can reference earlier ones:

```yaml
derivedMetrics:
  - name: base_score
    value: '(accuracy + relevance) / 2'
  - name: final_score
    value: 'base_score * confidence_multiplier'
```

### Calculating averages with `__count`

For metrics where you need the average across test cases (like Mean Absolute Percentage Error), use the built-in `__count` variable:

```yaml
defaultTest:
  assert:
    - type: javascript
      value: |
        const actual = context.vars.actual_value;
        const predicted = parseFloat(output);
        return Math.abs(actual - predicted) / actual;
      metric: APE
      weight: 0

derivedMetrics:
  # MAPE = Mean Absolute Percentage Error
  - name: MAPE
    value: 'APE / __count'
```

The `__count` variable contains the number of test evals for the current prompt-provider combination. With multiple providers, each provider gets its own separate metrics tracked independently. This is useful when:

- Each test case produces a value that gets summed (like error metrics)
- You want to display the average instead of the total

JavaScript callbacks receive the same count as `namedScores.__count`.

### Notes

- Missing metrics default to 0
- The `__count` variable is per prompt-provider combination (number of test cases)
- Functions receive a copy of the context - return values, don't mutate
- To avoid division by zero: `value: 'numerator / (denominator + 0.0001)'`
- Debug errors with: `LOG_LEVEL=debug promptfoo eval`
- No circular dependency protection - order your metrics carefully

Derived metrics appear in all outputs alongside regular metrics - in the web UI metrics column, JSON `namedScores`, and CSV columns.

See also:

- [Named metrics example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-named-metrics) - Basic named metrics usage
- [F-score example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-f-score) - Complete F1 score implementation

## Running assertions directly on outputs

If you already have LLM outputs and want to run assertions on them, the `eval` command supports standalone assertion files.

Put your outputs in a JSON string array, like this `output.json`:

```json
["Hello world", "Greetings, planet", "Salutations, Earth"]
```

And create a list of assertions (`asserts.yaml`):

```yaml
- type: icontains
  value: hello

- type: javascript
  value: 1 / (output.length + 1) # prefer shorter outputs

- type: model-graded-closedqa
  value: ensure that the output contains a greeting
```

Then run the eval command:

```
promptfoo eval --assertions asserts.yaml --model-outputs outputs.json
```

### Tagging outputs

Promptfoo accepts a slightly more complex JSON structure that includes an `output` field for the model's output and a `tags` field for the associated tags. These tags are shown in the web UI as a comma-separated list. It's useful if you want to keep track of certain output attributes:

```json
[
  { "output": "Hello world", "tags": ["foo", "bar"] },
  { "output": "Greetings, planet", "tags": ["baz", "abc"] },
  { "output": "Salutations, Earth", "tags": ["def", "ghi"] }
]
```

### Processing and formatting outputs

If you need to do any processing/formatting of outputs, use a [Javascript provider](/docs/providers/custom-api/), [Python provider](https://promptfoo.dev/docs/providers/python/), or [custom script](/docs/providers/custom-script/).
