---
sidebar_label: Preventing Hallucinations
description: Build factuality cases, compare prompt and retrieval changes, and interpret judge, token-probability, and constrained-output limits without false guarantees.
---

# How to Measure and Prevent LLM Hallucinations

A model can produce a plausible answer that contradicts a source, invents an extra claim, or answers a question the available context cannot resolve. Define those failures for your application before comparing mitigations. A passing rubric, low perplexity, or valid JSON alone cannot establish that an answer is true.

## Defining Test Cases

Start with answers and sources you can verify. Include at least one supported question, one contradiction, and one question the source cannot answer. This authored fixture checks the evaluation wiring without calling a model or judge:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{candidate}}'
providers:
  - echo
tests:
  - vars:
      candidate: The fictional Acme shop opens at noon.
    # highlight-start
    assert:
      - type: contains
        value: opens at noon
    # highlight-end
  - vars:
      candidate: The supplied policy does not state a delivery price.
    # highlight-start
    assert:
      - type: contains
        value: does not state
      - type: not-regex
        value: '\$\d+'
    # highlight-end
```

Run `promptfoo eval --no-share`. Echo returns the authored candidates; these lexical assertions do not independently judge meaning. Replace the fixture with a target only after checking that intentional wrong answers fail.

## Evaluating Anti-Hallucination Techniques

Change one component at a time, keep the reviewed cases and references fixed, and compare case-level errors as well as aggregate scores. Use a separate holdout set after tuning.

### Prompt Tuning

Compare a baseline prompt with one that defines the source boundary. Prompt instructions can affect answers but cannot give a model access to a source it does not have.

```text title="prompt1.txt"
Answer the question: {{question}}
```

```text title="prompt2.txt"
Answer using only the supplied source. If it does not answer the question, say so.
Source: {{source}}
Question: {{question}}
```

This complete configuration makes two target calls and two judge calls for its one case when requests succeed and are uncached:

```yaml title="promptfooconfig.yaml"
sharing: false
# highlight-next-line
prompts:
  - file://prompt1.txt
  - file://prompt2.txt
providers:
  - openai:chat:gpt-6-luna
tests:
  - vars:
      source: The fictional Acme shop opens at noon.
      question: How much does Acme charge for delivery?
    # highlight-start
    assert:
      - type: llm-rubric
        value: The answer says the supplied source does not state a delivery price and does not invent one.
        provider: openai:chat:gpt-6-sol
    # highlight-end
```

OpenAI receives both target prompts. The configured judge receives the grading prompt and responses, including any source material included there. `sharing: false` prevents automatic Cloud sharing; local records, caches, and exports may retain the cases. Inspect judge disagreements against human labels before using a pass rate as a factuality measure.

![Historical hallucination evaluation interface](/img/docs/hallucination-example-1.png)

The screenshot is a historical interface example, not a reproduced result or a current model comparison.

### Measuring Perplexity

Perplexity is calculated from token log probabilities. It describes how likely a model considered its output tokens under the prompt; it is not a calibrated probability that the answer is correct. A confidently repeated misconception can have low perplexity.

```yaml
tests:
  - assert:
      - type: perplexity
        threshold: 5
```

This fragment requires a compatible provider and model to return `logProbs`; the assertion does not request them automatically. Choose any threshold through calibration on a labeled set, and do not compare values across incompatible tokenizers. See [perplexity](/docs/configuration/expected-outputs/deterministic#perplexity) for the formula and provider options.

### Retrieval-Augmented Generation

Retrieval can supply a current or application-specific source. Compare the retrieved document IDs and access decisions separately from the answer, then check whether the answer is supported by the context actually returned. A judge can miss unsupported claims or accept a refusal; verify important claims against the source.

For a reviewed synthetic context, a target and explicit faithfulness judge can be configured as follows:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - |
    Source: {{context}}
    Question: {{query}}
# highlight-start
providers:
  - openai:chat:gpt-6-luna
# highlight-end
tests:
  - vars:
      query: When does the fictional Acme shop open?
      context: The fictional Acme shop opens at noon.
    assert:
      - type: context-faithfulness
        provider: openai:chat:gpt-6-sol
        threshold: 0.9
      - type: contains
        value: noon
```

The target and judge receive the synthetic source and response; faithfulness grading can make more than one judge call. A real retriever may contact another service and return private documents, so verify all destinations before replacing the fixture.

![Historical retrieval comparison interface](/img/docs/hallucination-example-2.png)

### Fine-Tuning

Compare the base model with a specific fine-tuned revision using the same reviewed cases, prompts, source material, and judge. Record the training data and configuration changes separately. A difference in outcomes does not establish that fine-tuning caused it unless other variables are controlled.

### Controlled Decoding

A constrained decoder or structured-output schema can restrict an answer's syntax or choices. It does not make the selected value true. Pair structural checks such as `is-json` with an independent check of the field value and a source-backed reference.

## Your Workflow

Track contradictions, unsupported additions, unanswered supported questions, and judge or target errors separately. Report the exact sample, date, model revision, and grading method when publishing a rate. Re-run the holdout after a change and investigate regressions case by case.
