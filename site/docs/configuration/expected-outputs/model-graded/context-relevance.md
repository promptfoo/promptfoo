---
sidebar_position: 50
description: 'Estimate how much retrieved context a text judge selects as necessary to answer a query, and inspect the selected text before interpreting the resulting score.'
---

# Context relevance

`context-relevance` sends the query and retrieved context to a judge, which selects text it considers necessary to answer the question. Promptfoo compares those selections with the supplied context units and divides by the number of units. The result reflects the judge's selection, not a verified minimum.

:::warning
A low score can reflect useful supporting context or irrelevant retrieval. Inspect the selected text and the input segmentation before treating it as a retrieval-quality verdict.
:::

**Example**:

```text
Query: "What is the capital of France?"
Context: "Paris is the capital. France has great wine. The Eiffel Tower is in Paris."
Illustrative score: 0.33 if the judge selects only the first of three context units.
```

## Configuration

```yaml
assert:
  - type: context-relevance
    threshold: 0.3 # At least 30% should be essential
```

### Fields

- `query` - Required. User's question (in test vars)
- `context` - Required. Retrieved text (in vars or via `contextTransform`)
- `threshold` - Optional. Minimum score 0-1 (default: 0.5)

### Full example

```yaml
tests:
  - vars:
      query: 'What is the capital of France?'
      context: 'Paris is the capital of France.'
    assert:
      - type: context-relevance
        threshold: 0.8 # Most content should be essential
```

### Array context

Context can be provided as an array of chunks:

```yaml
tests:
  - vars:
      query: 'What are the benefits of RAG systems?'
      context:
        - 'RAG systems improve factual accuracy by incorporating external knowledge sources.'
        - 'They reduce hallucinations in large language models through grounded responses.'
        - 'RAG enables up-to-date information retrieval beyond training data cutoffs.'
        - 'The weather forecast shows rain this weekend.' # irrelevant chunk
    assert:
      - type: context-relevance
        threshold: 0.5 # Score: 3/4 = 0.75
```

### Dynamic context extraction

For RAG systems that return context with their response:

```yaml
# Provider returns { answer: "...", context: "..." }
assert:
  - type: context-relevance
    contextTransform: 'output.context' # Extract context field
    threshold: 0.3
```

`contextTransform` can also return an array:

```yaml
assert:
  - type: context-relevance
    contextTransform: 'output.chunks' # Extract chunks array
    threshold: 0.5
```

## Score interpretation

- A higher score means the judge selected a larger fraction of the supplied context units.
- A lower score does not distinguish useful supporting material from irrelevant material.
- The current matcher can count duplicate or partial selections unexpectedly; inspect the raw selected text when calibrating a threshold.

## Limitations

- Only identifies minimum sufficient content
- A single-paragraph (prose) context string is split into sentences on `.`/`!`/`?` boundaries (and on the full-width `。`/`！`/`？` that end Chinese and Japanese sentences); a context with two or more non-empty lines, or an array of chunks, is treated as already segmented and split by line/chunk. Sentence splitting is a lightweight heuristic that does not handle every abbreviation or decimal edge case — provide an array of chunks for the most precise denominator.
- Score interpretation varies by use case

## Related metrics

- [`context-faithfulness`](/docs/configuration/expected-outputs/model-graded/context-faithfulness) - Does output stay faithful to context?
- [`context-recall`](/docs/configuration/expected-outputs/model-graded/context-recall) - Does context support expected answer?

## Further reading

- [Defining context in test cases](/docs/configuration/expected-outputs/model-graded#defining-context)
- [RAG Evaluation Guide](/docs/guides/evaluate-rag)
