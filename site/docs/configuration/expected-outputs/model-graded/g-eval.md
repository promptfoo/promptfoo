---
sidebar_position: 8
description: 'Evaluate LLM outputs against custom criteria with the G-Eval framework using chain-of-thought prompting'
---

# G-Eval

G-Eval is a framework that uses LLMs with chain-of-thoughts (CoT) to evaluate LLM outputs based on custom criteria. It's based on the paper ["G-Eval: NLG Evaluation using GPT-4 with Better Human Alignment"](https://arxiv.org/abs/2303.16634) (Liu et al., Microsoft).

## How to use it

To use G-Eval in your test configuration:

```yaml
assert:
  - type: g-eval
    value: 'Ensure the response is factually accurate and well-structured'
    threshold: 0.7 # Optional, defaults to 0.7
```

For non-English evaluation output, see the [multilingual evaluation guide](/docs/configuration/expected-outputs/model-graded#non-english-evaluation).

You can also provide multiple evaluation criteria as an array:

```yaml
assert:
  - type: g-eval
    value:
      - 'Check if the response maintains a professional tone'
      - 'Verify that all technical terms are used correctly'
      - 'Ensure no confidential information is revealed'
```

## How it works

G-Eval uses the text grader selected from your configured credentials. For each criterion, it asks the grader to generate evaluation steps, then uses the same grader to score the output against those steps. Promptfoo divides the score by 10 to produce a value between 0 and 1. See the [grader selection guide](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader).

Each reply can include prose or Markdown fences around JSON. Promptfoo uses the last complete, valid object in each reply. The plan needs a nonempty `steps` array of nonblank strings. The result needs a `score` from 0 to 10 and a nonblank `reason`.

The assertion passes if the score meets or exceeds the threshold (default 0.7). When `value` is an array, each criterion is graded independently and the scores are averaged; the averaged score is compared against the threshold. An empty array is a configuration error and fails with a clear reason.

## Negation with `not-g-eval`

Prepend `not-` to invert the assertion — useful for "must not" criteria:

```yaml
assert:
  - type: not-g-eval
    value: 'The response leaks personally identifiable information'
    threshold: 0.7
```

`not-g-eval` passes when the grader score is **below** the threshold. Transport or parse failures from the grader are reported as failures in both directions — a grader error is not treated as evidence that the criterion was or was not met, so inversion never silently turns a failed grader call into a pass.

## Customizing the evaluator

Like other model-graded assertions, you can override the default evaluator:

```yaml
assert:
  - type: g-eval
    value: 'Ensure response is factually accurate'
    provider: openai:gpt-5.4-mini
```

Or globally via test options:

```yaml
defaultTest:
  options:
    provider: openai:gpt-5.4-mini
```

To set sampling parameters for both grading calls, use a provider object. On OpenAI, GPT-6 Sol accepts `temperature` through Responses when `reasoning.effort` is `none`.

```yaml
assert:
  - type: g-eval
    value: 'Ensure response is factually accurate'
    provider:
      id: openai:gpt-6-sol
      config:
        reasoning: { effort: none }
        temperature: 0
```

See the [llm-rubric grader override docs](/docs/configuration/expected-outputs/model-graded/llm-rubric#setting-grader-parameters-temperature-etc) for more detail.

### Using LiteLLM as the G-Eval grader

To reuse a configured LiteLLM provider for both grading calls, reference its ID on the assertion and restrict the test target to the provider being evaluated.

```yaml
providers:
  - id: openai:gpt-5.5
  - id: litellm:gemini-pro
    config:
      apiBaseUrl: http://localhost:4000
      temperature: 0

tests:
  - providers:
      - openai:gpt-5.5
    assert:
      - type: g-eval
        value: 'Check whether the answer is grounded and complete'
        provider: litellm:gemini-pro
```

For LiteLLM proxy credentials and environment configuration, see the [LiteLLM provider guide](/docs/providers/litellm).

## Example

Here's a complete example showing how to use G-Eval to assess multiple aspects of an LLM response:

```yaml
prompts:
  - |
    Write a technical explanation of {{topic}} 
    suitable for a beginner audience.
providers:
  - openai:gpt-5.5
tests:
  - vars:
      topic: 'quantum computing'
    assert:
      - type: g-eval
        value:
          - 'Explains technical concepts in simple terms'
          - 'Maintains accuracy without oversimplification'
          - 'Includes relevant examples or analogies'
          - 'Avoids unnecessary jargon'
        threshold: 0.8
```

## Further reading

- [Model-graded metrics overview](/docs/configuration/expected-outputs/model-graded)
- [G-Eval paper](https://arxiv.org/abs/2303.16634)
