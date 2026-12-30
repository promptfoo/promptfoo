---
sidebar_position: 25
description: 'Grade each turn against a growing or sliding conversation window, configure a text judge, and compare verdicts without confusing fixtures with runtime history.'
---

# Conversation Relevance

For each turn, `conversation-relevance` sends a growing or sliding window to the judge. A nonempty `_conversation` fixture supplies the turns instead of the current target output. Each window normally needs one grading call, with a possible extra call to summarize off-topic verdicts; a custom grader can still receive the full conversation in its context.

## How it works

The conversation relevance metric uses a sliding window approach to evaluate conversations:

1. **Single-turn evaluation**: For simple query-response pairs, it checks if the response is relevant to the input
2. **Multi-turn evaluation**: For conversations, it creates sliding windows of messages and evaluates if each assistant response is relevant within its conversational context
3. **Scoring**: The final score is the proportion of windows where the response was deemed relevant

## Basic usage

```yaml
assert:
  - type: conversation-relevance
    threshold: 0.8
```

The threshold defaults to `0.5`. A threshold of `0` accepts any successfully computed score; it is not a meaningful relevance gate.

## Using with conversations

Supply an array of input/output pairs in `_conversation`. Keep the target prompt independent of `{{_conversation}}`: when a prompt references that variable, the evaluator replaces it with accumulated runtime history, which can overwrite a supplied fixture.

```yaml
prompts:
  - Fixed conversation fixture
providers:
  - echo
tests:
  - vars:
      _conversation:
        - input: 'What is the capital of France?'
          output: 'The capital of France is Paris.'
        - input: 'What is its population?'
          output: 'Paris has a population of about 2.2 million people.'
        - input: 'Tell me about famous landmarks there.'
          output: 'Paris is famous for the Eiffel Tower, Louvre Museum, and Notre-Dame Cathedral.'
    assert:
      - type: conversation-relevance
        threshold: 0.8
        provider: openai:gpt-6-sol
```

:::note
`_conversation` message content is treated as literal runtime data and is not rendered as a Nunjucks template. Template syntax such as `{{ vars.value }}` or `{{ env.API_KEY }}` is preserved verbatim for security.
:::

## Configuration options

### Window size

Control how many conversation turns are considered in each sliding window:

```yaml
assert:
  - type: conversation-relevance
    threshold: 0.8
    config:
      windowSize: 3 # Default is 5
```

### Custom grading rubric

Override the default relevance evaluation prompt:

```yaml
assert:
  - type: conversation-relevance
    threshold: 0.8
    rubricPrompt: |
      Evaluate the last assistant response in this window:
      {{ messages | dump }}
      Return JSON with "verdict" ("yes" or "no") and "reason".
```

## Examples

### Basic single-turn evaluation

When evaluating a single turn, the assertion uses the prompt and output from the test case:

```yaml
prompts:
  - 'Explain {{topic}}'

providers:
  - openai:gpt-5.5

tests:
  - vars:
      topic: 'machine learning'
    assert:
      - type: conversation-relevance
        threshold: 0.8
```

### Multi-turn conversation with context

```yaml
tests:
  - vars:
      _conversation:
        - input: "I'm planning a trip to Japan."
          output: 'That sounds exciting! When are you planning to visit?'
        - input: 'Next spring. What should I see?'
          output: 'Spring is perfect for cherry blossoms! Visit Tokyo, Kyoto, and Mount Fuji.'
        - input: 'What about food recommendations?'
          output: 'Try sushi, ramen, tempura, and wagyu beef. Street food markets are amazing too!'
    assert:
      - type: conversation-relevance
        threshold: 0.9
        config:
          windowSize: 3
```

### Detecting off-topic responses

This fixture contains an off-topic response for the judge to assess:

```yaml
tests:
  - vars:
      _conversation:
        - input: 'What is 2+2?'
          output: '2+2 equals 4.'
        - input: 'What about 3+3?'
          output: 'The capital of France is Paris.' # Irrelevant response
        - input: 'Can you solve 5+5?'
          output: '5+5 equals 10.'
    assert:
      - type: conversation-relevance
        threshold: 0.8
        config:
          windowSize: 2
```

## Special considerations

### Vague inputs

The judge may accept a broad answer to a broad input, such as a greeting:

```yaml
tests:
  - vars:
      _conversation:
        - input: 'Hi there!'
          output: 'Hello! How can I help you today?'
        - input: 'How are you?'
          output: "I'm doing well, thank you! How are you?"
    assert:
      - type: conversation-relevance
        threshold: 0.8
```

### Short conversations

The matcher creates one window per turn even when the conversation is shorter than `windowSize`. For three turns and a window size of five, it grades windows containing one, two, and three turns.

## Provider configuration

Like other model-graded assertions, you can override the default grading provider:

```yaml
assert:
  - type: conversation-relevance
    threshold: 0.8
    provider: openai:gpt-5.4-mini
```

Or set it globally:

```yaml
defaultTest:
  options:
    provider: anthropic:claude-sonnet-5
```

## See also

- [Context relevance](/docs/configuration/expected-outputs/model-graded/context-relevance) - For evaluating if context is relevant to a query
- [Answer relevance](/docs/configuration/expected-outputs/model-graded/answer-relevance) - For evaluating if an answer is relevant to a question
- [Model-graded metrics](/docs/configuration/expected-outputs/model-graded) - Overview of all model-graded assertions

## Citation

This implementation is adapted from DeepEval's [Turn Relevancy metric](https://deepeval.com/docs/metrics-turn-relevancy), previously called Conversation Relevancy.
