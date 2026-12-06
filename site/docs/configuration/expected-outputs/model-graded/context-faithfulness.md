---
sidebar_position: 50
description: Ask a judge to extract answer statements and assess their support in supplied context, with explicit call counts, scoring limits, and data recipients.
---

# Context faithfulness

`context-faithfulness` asks a text judge to extract statements from an answer, then asks the judge whether the supplied context supports them. With successful uncached requests, this takes two judge calls. A high score can miss claims that the first call failed to extract; it does not establish that the context itself is true.

## Configuration

```yaml
tests:
  - assert:
      - type: context-faithfulness
        provider: openai:chat:gpt-6-sol
        threshold: 0.9
```

### Fields

- `query`: Required question string in test variables.
- `context`: Required nonempty string or array of nonempty strings in test variables, or context supplied by `contextTransform`.
- `threshold`: Minimum score; defaults to `0.5`.
- `provider`: Judge. Set it explicitly when the recipient or model matters.

### Full example

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - The fictional Acme shop opens at noon.
providers:
  - echo
tests:
  - vars:
      query: When does the fictional Acme shop open?
      context: The fictional Acme shop opens at noon.
    assert:
      - type: context-faithfulness
        provider: openai:chat:gpt-6-sol
        threshold: 0.9
```

Echo returns the authored answer without a target API call. OpenAI receives the query and answer for statement extraction, then the context and extracted statements for support grading. Local records and exports can retain the answer, context, and grading details; `sharing: false` prevents automatic Cloud sharing.

### Array context

Context chunks are joined for grading:

```yaml
tests:
  - vars:
      query: When is the fictional shop open?
      context:
        - The shop opens at noon.
        - It closes at six.
    assert:
      - type: context-faithfulness
        provider: openai:chat:gpt-6-sol
```

### Dynamic context extraction

If the provider-stage response is an object containing `answer` and `context`, transform the answer to the string required by the assertion and extract context from the provider-stage snapshot:

```yaml
tests:
  - vars:
      query: When does the shop open?
    options:
      transform: output.answer
    assert:
      - type: context-faithfulness
        contextTransform: output.context
        provider: openai:chat:gpt-6-sol
```

The snapshot is the output after any provider transform and before the test transform. Check that both fields have the expected types; a transform error is unavailable evidence.

### Custom grading

Use an assertion-level `provider`, `defaultTest.options.provider`, or `--grader` to select the text judge. The judge receives the query, answer, context, and extracted statements across the two calls. If you customize `rubricPrompt`, this assertion expects an array of two prompt templates, one for each stage.

## Limitations

The score uses the extracted statements as its denominator and treats missing support verdicts as unsupported. It cannot count a claim that was omitted during extraction. A malformed or failed judge response is a grading failure; aggregate thresholds or zero weights can still mask failed components in this version, so inspect errors and component results separately. Context is retained in assertion metadata even on a failure.

## Related metrics

- [`context-relevance`](/docs/configuration/expected-outputs/model-graded/context-relevance) assesses which context units a judge selects for a query.
- [`context-recall`](/docs/configuration/expected-outputs/model-graded/context-recall) assesses support for an authored expected answer.

## Further reading

- [Defining context in test cases](/docs/configuration/expected-outputs/model-graded#defining-context)
- [RAG Evaluation Guide](/docs/guides/evaluate-rag)
