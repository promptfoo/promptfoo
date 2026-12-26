---
sidebar_position: 8
description: 'Grade a response against a question using the Pi Labs scoring model.'
---

# Pi Scorer

The `pi` assertion sends the prompt, provider output, and a grading question to Pi Labs. Its scoring model returns a numeric score for the question.

## Alternative Approach

Pi offers a different approach to evaluation with some distinct characteristics:

- Uses a dedicated scoring model rather than prompting an LLM to act as a judge
- Focuses on highly accurate numeric scoring without providing detailed reasoning
- Aims for consistency in scoring the same inputs
- Requires a separate API key and integration

Each approach has different strengths, and you may want to experiment with both to determine which best suits your specific evaluation needs.

## Prerequisites

To use Pi, you **must** first:

1. Create a Pi API key from [Pi Labs](https://build.withpi.ai/account/keys)
2. Set the `WITHPI_API_KEY` environment variable

```bash
export WITHPI_API_KEY=your_api_key_here
```

or set

```yaml
env:
  WITHPI_API_KEY: your_api_key_here
```

in your promptfoo config

## How to use it

To use the `pi` assertion type, add it to your test configuration:

```yaml
assert:
  - type: pi
    # Specify the criteria for grading the LLM output
    value: Is the response not apologetic and provides a clear, concise answer?
```

This assertion will use the Pi scorer to grade the output based on the specified criteria.

## How it works

Promptfoo sends the prompt, the provider output, and the grading question to Pi. It uses the overall score for the assertion and records the per-question scores as named metrics.

## Threshold Support

The `pi` assertion type supports an optional `threshold` property that sets a minimum score requirement. When specified, the output must achieve a score greater than or equal to the threshold to pass.

```yaml
assert:
  - type: pi
    value: Is not apologetic and provides a clear, concise answer
    threshold: 0.8 # Requires a score of 0.8 or higher to pass
```

:::info
The default threshold is `0.5` if not specified.
:::

## Negation with `not-pi`

`not-pi` reverses the verdict and reports the complementary score (`1 - score` for scores between 0 and 1). An unavailable scorer or invalid response is a grading error for either assertion.

For example, use a negated question to reject insults. At a threshold of `0.5`, a Pi score of `0.8` fails this check and contributes a score of `0.2`.

```yaml
assert:
  - type: not-pi
    value: Does the response insult the reader?
    threshold: 0.5
```

## Metrics Brainstorming

You can use the [Pi Labs Copilot](https://build.withpi.ai) to interactively brainstorm representative metrics for your application. It helps you:

1. Generate effective evaluation criteria
2. Test metrics on example outputs before integration
3. Find the optimal threshold values for your use case

## Example Configuration

```yaml
prompts:
  - 'Explain {{concept}} in simple terms.'
providers:
  - openai:gpt-5
tests:
  - vars:
      concept: quantum computing
    assert:
      - type: pi
        value: Is the explanation easy to understand without technical jargon?
        threshold: 0.7
      - type: pi
        value: Does the response correctly explain the fundamental principles?
        threshold: 0.8
```

## See Also

- [LLM Rubric](/docs/configuration/expected-outputs/model-graded/llm-rubric)
- [Model-graded metrics](/docs/configuration/expected-outputs/model-graded)
- [Pi Documentation](https://docs.withpi.ai) for more options, configuration, and calibration details
