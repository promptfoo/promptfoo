---
title: Max-score assertion
description: Select the candidate with the highest aggregate score from other assertions in the same test, with optional type weights, a method, and a minimum threshold.
sidebar_label: Max Score
---

# Max Score

For candidates grouped under the same test, `max-score` picks the highest aggregate score from their other assertions; those assertions need not have passed. The comparison adds no judge call, though the scoring assertions may use paid graders. A tie goes to the first candidate in the comparison input, whose order may vary.

## When to use max-score

Use `max-score` when you want to:

- Select an output using scores from existing assertions
- Combine multiple metrics with different importance (weights)
- Compare scores without making an additional judge call
- Select outputs based on a combination of correctness, quality, and other metrics

## How it works

1. All regular assertions run first on each output
2. `max-score` collects the scores from these assertions
3. Calculates an aggregate score for each output (average by default)
4. Selects the output with the highest aggregate score
5. Returns pass=true for the highest scoring output, pass=false for others

## Basic usage

```yaml
prompts:
  - 'red'
  - 'red blue'
  - 'red blue green'
providers:
  - echo
tests:
  - assert:
      - type: javascript
        value: Math.min(output.split(/\s+/).length / 3, 1)
      - type: max-score
```

To create [named metrics](../index.md#defining-named-metrics), set `metric` on the assertions that supply the scores. Named-metric aggregation skips `max-score`. For each scored output, `max-score` records `maxScore`, `assertionCount`, and `totalWeight` in the row's `gradingResult.namedScores`.

## Configuration options

### Aggregation method

Choose how scores are combined:

```yaml
assert:
  - type: max-score
    value:
      method: average # Default: average | sum
```

### Weighted scoring

Give different importance to different assertions by specifying weights per assertion type:

```yaml
assert:
  - type: python
    value: "'def ' in output"
  - type: llm-rubric # Test quality
    value: 'Well documented'
  - type: max-score
    value:
      weights:
        python: 3 # Correctness is 3x more important
        llm-rubric: 1 # Documentation is 1x weight
```

#### How weights work

- Each assertion type can have a custom weight (default: 1.0)
- Weights must be finite numbers. Quoted YAML strings such as `"3"`, booleans, nulls, and non-finite numbers are rejected instead of being coerced during ranking.
- A weight of `0` excludes that assertion type from the weighted score; fractional weights are supported.
- An assertion with its own `weight: 0` (a metric-only measurement) is also excluded from the ranking, as are the assertions inside an `assert-set` with `weight: 0`.
- For `method: average`, the final score is: `sum(score × weight) / sum(weights)`
- For `method: sum`, the final score is: `sum(score × weight)`
- Weights apply to all assertions of that type
- These comparison weights are separate from an assertion's ordinary `weight`. A larger comparison weight does not make a criterion mandatory; a candidate can still win after failing it.

Example calculation with `method: average`:

```
Output A: python=1.0, llm-rubric=0.5, contains=1.0
Weights:  python=3,   llm-rubric=1,   contains=1 (default)

Score = (1.0×3 + 0.5×1 + 1.0×1) / (3 + 1 + 1)
      = (3.0 + 0.5 + 1.0) / 5
      = 0.9
```

### Minimum threshold

Require a minimum score for selection:

```yaml
assert:
  - type: max-score
    value:
      threshold: 0.7 # Only select if average score >= 0.7
```

## Scoring details

- **Binary assertions** (pass/fail): Score as 1.0 or 0.0
- **Scored assertions**: Use the numeric score (typically 0-1 range)
- **Default weights**: 1.0 for all assertions
- **Tie breaking**: The first candidate in the comparison input wins.

## Examples

### Example 1: Multi-criteria code selection

```yaml
prompts:
  - 'Write a Python function to {{task}}'
  - 'Write an optimized Python function to {{task}}'
  - 'Write a documented Python function to {{task}}'

providers:
  - openai:gpt-5.4-mini

tests:
  - vars:
      task: 'merge two sorted lists'
    assert:
      - type: contains
        value: 'def merge_lists'

      - type: llm-rubric
        value: 'Code has O(n+m) time complexity'

      - type: llm-rubric
        value: 'Code is well documented with docstring'

      - type: max-score
        value:
          weights:
            contains: 3 # Textual function-name check; does not execute the code
            llm-rubric: 1 # Each quality metric has weight 1
```

### Example 2: Content generation selection

```yaml
prompts:
  - 'Explain {{concept}} simply'
  - 'Explain {{concept}} in detail'
  - 'Explain {{concept}} with examples'

providers:
  - anthropic:claude-haiku-4-5

tests:
  - vars:
      concept: 'machine learning'
    assert:
      - type: llm-rubric
        value: 'Explanation is accurate'

      - type: llm-rubric
        value: 'Explanation is clear and easy to understand'

      - type: contains
        value: 'example'

      - type: max-score
        value:
          method: average # All criteria equally important
```

### Example 3: API response selection

```yaml
tests:
  - vars:
      query: 'weather in Paris'
    assert:
      - type: is-json

      - type: contains-json
        value:
          required: ['temperature', 'humidity', 'conditions']

      - type: llm-rubric
        value: 'Response includes all requested weather data'

      - type: latency
        threshold: 1000 # Under 1 second

      - type: max-score
        value:
          weights:
            is-json: 2 # Higher weight does not make this a hard requirement
            contains-json: 2
            llm-rubric: 1 # Quality check
            latency: 1 # Performance matters
```

## Comparison with select-best

| Feature          | max-score                         | select-best                                               |
| ---------------- | --------------------------------- | --------------------------------------------------------- |
| Selection method | Aggregate scores from assertions  | LLM judgment                                              |
| API calls        | No additional comparison call     | Normally one judge call per comparison, excluding retries |
| Reproducibility  | Depends on inputs and tie order   | Depends on judge and inputs                               |
| Best for         | Existing numeric scores           | A comparative rubric                                      |
| Transparency     | Shows exact scores                | Shows LLM reasoning                                       |
| Cost             | Scoring assertions can incur cost | Judge calls can incur cost                                |

## Edge cases

- **No other assertions**: Error - max-score requires at least one assertion to aggregate
- **Tie scores**: First output wins (by index)
- **All outputs fail**: Still selects the highest scorer ("least bad")
- **Below threshold**: No output selected if threshold is specified and not met

## Tips

1. **Use relevant assertions**: Extra assertions can dilute or distort the score.
2. **Weight important criteria**: Use weights to emphasize what matters most
3. **Combine with select-best**: You can use both in the same test for comparison
4. **Debug with scores**: The output shows aggregate scores for transparency

## Further reading

- [Model-graded metrics](/docs/configuration/expected-outputs/model-graded) for other model-based assertions
- [Select best](/docs/configuration/expected-outputs/model-graded/select-best) for subjective selection
- [Assertions](/docs/configuration/expected-outputs) for all available assertion types

Responses with target execution errors retain their error status and are excluded from winner selection. On resume, completed comparisons are preserved even when another response has a terminal target error.
