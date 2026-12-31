---
sidebar_label: Select Best
description: Compare candidate outputs for one test with a configured judge, inspect the selected row and verdict format, and account for grading calls and data recipients.
---

# Select Best

`select-best` sends candidate outputs grouped under the same test and a selection criterion to a judge. The selected row passes and the others fail. A selection is the judge's preference under that criterion; it is not an objective ranking or proof that the selected response is correct.

### How to use it

Place the comparison assertion on a test that produces at least two candidates:

```yaml
tests:
  - assert:
      - type: select-best
        value: Choose the shorter response.
        provider: openai:chat:gpt-6-sol
```

### How it works

Promptfoo groups candidate rows, sends the criterion and outputs to the judge, and interprets its selection as a zero-based index. The parser extracts the first integer anywhere in the response; a stray number can be mistaken for the verdict. Inspect judge errors, malformed responses, and target errors before using selections in a gate.

With `select-best` alone, the winner scores `1` by default. Other assertions or a custom scoring function determine the winner's score when configured. The winner must still meet the test's passing criteria. All other outputs score `0`.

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

This authored Echo fixture produces two candidate outputs and normally makes one external judge call when uncached:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - A short authored response.
  - A longer authored response with additional detail.
providers:
  - echo
tests:
  - assert:
      - type: select-best
        value: Choose the shorter response.
        provider: openai:chat:gpt-6-sol
```

OpenAI receives both candidates and the criterion. Echo makes no target API calls. Local records, caches, and exports may retain the candidates and judge result; `sharing: false` prevents automatic Cloud sharing.

### Overriding the Grader

Set `provider` on the assertion, use `defaultTest.options.provider`, or pass `--grader` on the command line. The default judge otherwise depends on available configuration and credentials. Resuming a run with redacted grader credentials requires a matching provider ID and nonsecret configuration.

### Customizing the Prompt

Promptfoo leaves failed targets out of `outputs` and keeps their errors in the results. An empty reply from a successful target still counts. Return the zero-based index in `outputs`. For example, if the first of three targets fails, index `0` selects the second target.

If only one reply remains, the judge receives it at index `0`. If all targets fail, Promptfoo skips the judge call.

A custom `rubricPrompt` can use `outputs` and `criteria`. Ask for only the zero-based index to reduce ambiguity in the current parser:

```yaml
defaultTest:
  options:
    rubricPrompt: |
      {% for output in outputs %}
      Output {{ loop.index0 }}: {{ output }}
      {% endfor %}
      Criterion: {{ criteria }}
      Return only the index of the selected output.
```

# Further reading

See [model-graded metrics](/docs/configuration/expected-outputs/model-graded) for other judge-based checks.
