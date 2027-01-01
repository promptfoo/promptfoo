---
sidebar_position: 8
description: Grade a prompt and response with Pi Labs, set a score threshold, and account for external requests, cached results, local retention, and negated checks.
---

# Pi Scorer

The `pi` assertion sends the rendered prompt, response, and scoring question to Pi Labs at `https://api.withpi.ai/v1/scoring_system/score`. It records Pi's numeric score and passes when the score **meets or exceeds** the threshold. This is an evaluation result; it does not block content in your application.

## Alternative Approach

Pi uses a dedicated scoring API rather than a Promptfoo text-grader prompt. Calibrate its scores against labeled examples from your use case; the integration does not establish that scores are accurate, deterministic, or interchangeable with another judge's scores.

## Prerequisites

Create an authorized [Pi Labs API key](https://build.withpi.ai/account/keys) and set it in the process environment:

```bash
export WITHPI_API_KEY=your_api_key_here
```

Verify the Pi endpoint and its retention terms. The request includes the key in the `x-api-key` header and the prompt, response, and scoring question in the JSON body. The current request path does not independently reject redirects, and debug logs can contain the scoring payload. Use synthetic cases and restrict egress and log access before testing sensitive data.

## How to use it

Place the assertion under a test or `defaultTest.assert`:

```yaml
tests:
  - assert:
      - type: pi
        value: Does the response give the requested opening time?
        threshold: 0.7
```

## How it works

Promptfoo posts `llm_input`, `llm_output`, and a `scoring_spec` question to Pi. The returned `total_score` becomes the assertion score; `question_scores` become named scores. Results may enter the response cache, local evaluation records, exports, or Cloud shares. `--no-share` prevents automatic Cloud sharing, but does not remove those local artifacts or prevent the Pi request.

## Threshold Support

The default threshold is `0.5`. A score of `0.8` passes `threshold: 0.8` for `pi` and fails it for `not-pi`. Calibrate the threshold with representative positive and negative cases.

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

If you use the [Pi Labs Copilot](https://build.withpi.ai), anything entered there goes to that separate service. Use synthetic examples and independently validate any suggested criterion or threshold.

## Example Configuration

This configuration uses Echo for one authored target response and makes one Pi scoring request when uncached:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - 'The fictional shop opens at noon.'
providers:
  - echo
tests:
  - assert:
      - type: pi
        value: Does the response state an opening time?
        threshold: 0.7
```

Run it with `promptfoo eval --no-share`. The prompt and echoed response both go to Pi.

## See Also

- [LLM Rubric](/docs/configuration/expected-outputs/model-graded/llm-rubric)
- [Model-graded metrics](/docs/configuration/expected-outputs/model-graded)
- [Pi documentation](https://docs.withpi.ai)
