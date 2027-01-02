---
sidebar_position: 50
description: 'Ask a text judge which statements from an expected answer are supported by retrieved context, then review the returned attribution labels and recall score.'
---

# Context recall

`context-recall` asks a judge to label statements from an expected answer as supported by the retrieved context, then divides the supported labels by all labels returned. If the judge omits statements, the score can be too high. Without explicit context, the assertion uses the rendered prompt; it does not grade the target response.

**Example**:

```text
Expected: "Python was created by Guido van Rossum in 1991"
Context: "Python was released in 1991"
Illustrative judge result: 0.5 if it returns two labels, one supported and one unsupported.
```

## Configuration

```yaml
assert:
  - type: context-recall
    value: 'Python was created by Guido van Rossum in 1991'
    threshold: 1.0 # Context must support entire answer
```

### Fields

- `value` - Required. Expected answer/ground truth
- `context` - Optional. Supply nonempty text through `vars.context` or `contextTransform`.
  The prompt is used only when both are omitted.
- `threshold` - Optional. Minimum score 0-1 (default: 0.5)

### Full example

```yaml
prompts:
  - 'Answer the query: {{query}}'
providers:
  - echo
tests:
  - vars:
      query: 'Who created Python?'
      context: 'Guido van Rossum created Python in 1991.'
    assert:
      - type: context-recall
        value: 'Python was created by Guido van Rossum in 1991'
        threshold: 1.0
        provider: openai:gpt-6-sol
```

### Dynamic context extraction

For RAG systems that return context with their response:

```yaml
# Provider returns { answer: "...", context: "..." }
assert:
  - type: context-recall
    value: 'Expected answer here'
    contextTransform: 'output.context' # Extract context field
    threshold: 0.8
```

## Limitations

- Each returned attribution label is binary.
- The expected answer and context are sent to the configured judge.
- The score depends on the judge returning all relevant statements.
- Works best with factual statements
- Requires known correct answers

## Related metrics

- [`context-relevance`](/docs/configuration/expected-outputs/model-graded/context-relevance) - Is retrieved context relevant?
- [`context-faithfulness`](/docs/configuration/expected-outputs/model-graded/context-faithfulness) - Does output stay faithful to context?

## Further reading

- [Defining context in test cases](/docs/configuration/expected-outputs/model-graded#defining-context)
- [RAG Evaluation Guide](/docs/guides/evaluate-rag)
