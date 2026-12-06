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

Promptfoo groups candidate rows, sends the criterion and outputs to the judge, and interprets its selection as a zero-based index. In this version, the parser extracts the first integer anywhere in the response; a stray number can be mistaken for the verdict. Inspect judge errors, malformed responses, and target errors before using selections in a gate.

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
