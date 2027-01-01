---
sidebar_label: Answer Relevance
description: 'Estimate whether an answer addresses a query by generating three candidate questions with a text judge and comparing their embeddings with the query embedding.'
---

# Answer Relevance

`answer-relevance` asks a text grader for three candidate questions that the output might answer, then compares their embeddings with the query embedding. With successful, uncached requests, this uses three text-grader calls and four embedding calls. The score is the average cosine similarity, which can be negative; it does not measure factual accuracy or completeness.

### How to use it

To use the `answer-relevance` assertion type, add it to your test configuration like this:

```yaml
assert:
  - type: answer-relevance
    threshold: 0.7
```

If `threshold` is omitted, it defaults to `0.5`.

### How it works

The answer relevance checker:

1. Makes three separate text-grader calls to generate potential questions that the output could be answering. Each sample is cached separately and may be reused on later runs. Deterministic graders can return the same question for multiple samples.
2. Compares these questions with the original query using embedding similarity
3. Calculates a relevance score based on the similarity scores

A higher threshold requires the output to be more closely related to the original query. Empty embeddings, mismatched dimensions, or non-finite values cause a grading error for both `answer-relevance` and `not-answer-relevance`.

### Example Configuration

This configuration grades one target response:

```yaml
prompts:
  - 'Tell me about {{topic}}'
providers:
  - openai:gpt-6-luna
defaultTest:
  options:
    provider:
      text: openai:gpt-6-luna
      embedding: openai:embedding:text-embedding-3-small
tests:
  - vars:
      topic: quantum computing
    assert:
      - type: answer-relevance
        threshold: 0.8
```

### Overriding the Providers

The default text grader generates the questions, and the default embedding model compares them with the query. With `ANTHROPIC_API_KEY` and `VOYAGE_API_KEY` as your only provider credentials, Promptfoo uses Claude for the questions and Voyage for the comparisons. [Embedding selection](../similar.md)

Set `text` or `embedding` under `defaultTest.options.provider` to pin either model for the suite.

```yaml
defaultTest:
  options:
    provider:
      text:
        id: openai:gpt-6-luna
      embedding:
        id: openai:embedding:text-embedding-3-small
```

You can also override providers at the assertion level:

```yaml
assert:
  - type: answer-relevance
    threshold: 0.8
    provider:
      text: anthropic:claude-sonnet-5
      embedding: cohere:embedding:embed-english-v3.0
```

### Customizing the Prompt

You can customize the question generation prompt using the `rubricPrompt` property:

```yaml
defaultTest:
  options:
    rubricPrompt: |
      Given this answer: {{output}}

      Generate one question that this answer would be appropriate for.
      Make the question specific and directly related to the content.
```

# Further reading

See [model-graded metrics](/docs/configuration/expected-outputs/model-graded) for more options.
