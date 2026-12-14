---
sidebar_label: Select Best
description: Use an LLM judge to compare outputs from multiple prompts or providers in one test case. Select the response that best meets your criterion and mark the winner.
---

# Select Best

The `select-best` assertion compares multiple outputs in the same test case and selects the one that best meets a specified criterion. This is useful for comparing different prompt or model variations to determine which produces the best result.

### How to use it

To use the `select-best` assertion type, add it to your test configuration like this:

```yaml
assert:
  - type: select-best
    value: 'choose the most concise and accurate response'
```

Note: This assertion requires multiple prompts or providers to generate different outputs to compare.

### How it works

The select-best checker:

1. Takes all outputs from the test case
2. Evaluates each output against the specified criterion
3. Selects the best output
4. Returns pass=true for the winning output and pass=false for others

With `select-best` alone, the winner scores `1` by default. Other assertions or a custom scoring function determine the winner's score when configured. The winner must still meet the test's passing criteria. All other outputs score `0`.

The grader should return a single zero-based output index. Surrounding text such as `Text 2` is accepted when it contains only one distinct valid index. If it mentions multiple valid indexes, all outputs fail with an ambiguous-verdict reason instead of guessing a winner. Signed numbers, decimals, and digits embedded in words are not output indexes.

This check does not interpret prose: a lone index in the grader's reasoning can still be mistaken for its choice. Return only the final index in the grader output; keep any reasoning in a separate provider field.

### Using variables in criteria

The `value` is rendered with the test case's resolved `vars` before it is sent to the grader. This lets the criteria adapt to each test case:

```yaml
prompts:
  - 'Explain photosynthesis simply.'
  - 'Explain photosynthesis in technical detail.'
providers:
  - echo
tests:
  - vars:
      audience: children
    assert:
      - type: select-best
        value: 'Choose the response best suited for {{ audience }}'
```

To send Nunjucks delimiters to the grader literally, wrap them in a `{% raw %}` block:

```yaml
assert:
  - type: select-best
    value: '{% raw %}Choose the response that mentions {{placeholder}}{% endraw %}'
```

When rendering changes the criteria, the resolved text is recorded as `metadata.renderedAssertionValue` on each comparison result. The original template remains in the assertion value, and any metadata from the matcher (such as a cache hit) is preserved.

### Example Configuration

Here's a complete example showing how to use select-best to compare different prompt variations:

```yaml
prompts:
  - 'Write a tweet about {{topic}}'
  - 'Write a very concise, funny tweet about {{topic}}'
  - 'Compose a tweet about {{topic}} that will go viral'
providers:
  - openai:gpt-5
tests:
  - vars:
      topic: 'artificial intelligence'
    assert:
      - type: select-best
        value: 'choose the tweet that is most likely to get high engagement'
  - vars:
      topic: 'climate change'
    assert:
      - type: select-best
        value: 'choose the tweet that best balances information and humor'
```

### Overriding the Grader

Like other model-graded assertions, you can override the default grader:

1. Using the CLI:

   ```sh
   promptfoo eval --grader openai:gpt-5-mini
   ```

2. Using test options:

   ```yaml
   defaultTest:
     options:
       provider: openai:gpt-5-mini
   ```

3. Using assertion-level override:
   ```yaml
   assert:
     - type: select-best
       value: 'choose the most engaging response'
       provider: openai:gpt-5-mini
   ```

Resuming with redacted grader credentials requires a matching provider ID and nonsecret configuration. If a hook changed the grader’s settings or selected a runtime provider that cannot be reloaded, supply the matching grader configuration or rerun the eval.

### Customizing the Prompt

You can customize the evaluation prompt using the `rubricPrompt` property:

```yaml
defaultTest:
  options:
    rubricPrompt: |
      Here are {{ outputs | length }} responses:
      {% for output in outputs %}
      Output {{ loop.index0 }}: {{ output }}
      {% endfor %}

      Criteria: {{ criteria }}

      Analyze each output against the criteria.
      Choose the best output by responding with its index (0 to {{ outputs | length - 1 }}).
```

# Further reading

See [model-graded metrics](/docs/configuration/expected-outputs/model-graded) for more options.
