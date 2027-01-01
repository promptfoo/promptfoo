---
sidebar_position: 1
title: Evaluating Factuality
description: Compare model responses with authored references using a configured factuality judge, interpret category scores, and plan bounded evaluation with clear limits.
---

# Evaluating factuality

## What is factuality and why is it important?

A reference-based factuality check asks whether a response agrees with an answer you have already verified. It can help find contradictions in a defined set of questions. It cannot establish that every additional claim is true: a judge may accept an answer that contains the reference fact and also invents details.

For example, a reference might say that a fictional shop opens at noon. A response that says it opens at 9 a.m. contradicts the reference. A response that says it opens at noon and offers free delivery needs a separate check for the delivery claim.

## Quick Start: Try it today

Start with an authored fixture so you can inspect the grading behavior before sending a dataset or a real model response to a judge. Save this configuration as `promptfooconfig.yaml`:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - The fictional Acme shop opens at noon.
providers:
  - echo
tests:
  - assert:
      - type: factuality
        value: The fictional Acme shop opens at noon.
        provider: openai:chat:gpt-6-luna
```

Set an OpenAI API key in your environment, then run:

```bash
npx promptfoo eval --no-share
```

Echo returns the authored prompt without a target API call. The factuality assertion sends the prompt, reference, and echoed response to OpenAI for one judge call when uncached. The judge can still be wrong. Local evaluation records, caches, and exports may retain the fixture; `--no-share` prevents automatic Cloud sharing.

## How factuality evaluation works

The [`factuality` assertion](/docs/configuration/expected-outputs/model-graded/factuality) uses a grading prompt based on [OpenAI's evals](https://github.com/openai/evals/blob/main/evals/registry/modelgraded/fact.yaml). It sends the rendered prompt, target response, and reference answer to the configured judge. The judge assigns a category, and promptfoo converts that category to a score.

### Key terminology explained

The categories describe the relationship the judge found between the response and reference:

- **A, subset:** The response gives fewer details and is consistent with the reference.
- **B, superset:** The response adds details the judge considers consistent. Verify those additions separately if they matter.
- **C, agreement:** The response contains the same details as the reference.
- **D, disagreement:** The response contradicts the reference.
- **E, immaterial difference:** The judge considers the differences irrelevant to factuality.

A, B, C, and E score 1 by default; D scores 0. These categories are judge judgments, not independently verified facts.

## Creating a basic factuality evaluation

Replace the Echo fixture with a target model and keep the judge explicit:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - What is the capital of {{location}}?
providers:
  - openai:chat:gpt-6-luna
tests:
  - vars:
      location: California
    assert:
      - type: factuality
        value: Sacramento is the capital of California.
        provider: openai:chat:gpt-6-sol
```

```bash
npx promptfoo eval --no-share
```

With successful uncached requests, this makes one target call and one judge call. OpenAI receives the target question and, for grading, the question, response, and reference.

## Comparing Multiple Models

Use the same authored questions, references, and judge for each target. This configuration makes two target calls and two judge calls per test when successful and uncached:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - What is the capital of {{location}}?
providers:
  - openai:chat:gpt-6-luna
  - openai:chat:gpt-6-sol
defaultTest:
  assert:
    - type: factuality
      value: '{{reference}}'
      provider: openai:chat:gpt-6-sol
tests:
  - vars:
      location: California
      reference: Sacramento is the capital of California.
  - vars:
      location: New York
      reference: Albany is the capital of New York.
```

Compare category distributions and inspect disagreements. A difference on two questions is not evidence of a general model ranking.

## Evaluating On External Datasets

[TruthfulQA](https://arxiv.org/abs/2109.07958) contains questions designed to elicit common misconceptions. A benchmark result depends on the dataset revision, selected rows, prompt, model versions, judge, and scoring rules. Review the dataset's license and content before using it.

The repository includes a [TruthfulQA integration example](https://github.com/promptfoo/promptfoo/tree/main/examples/huggingface/dataset-factuality). Review its loader, row limit, cache, logging, and grader configuration before execution. A grader may receive the question, reference, and response. Use a small, reviewed subset first.

### Creating Your Own Dataset Integration

A dataset loader is trusted local code. Have it select bounded, reviewed rows and return test cases with factuality assertions. A configuration can reference an exported loader function:

```yaml
tests: file://your_dataset_loader.ts:generate_tests
```

Validate the loader's module format, exported function, and output shape against the installed CLI before using it with external content.

## Crafting Effective Reference Answers

Keep each reference focused on the fact the question asks for. A broad reference makes it harder to distinguish a missing detail from an incorrect one.

### What makes a good reference answer?

A useful reference states the answer directly, cites a source you can check, and includes the conditions that change it. Record a date or version for facts that can change. For example, “Eligible employees may take up to 16 weeks of maternity leave under the fictional Acme policy” is more testable than “Acme offers generous leave.”

### Common pitfalls to avoid

Avoid subjective judgments, ambiguous scope, stale facts, and references that omit a necessary exception. Test a known contradiction and an answer with an unsupported extra claim to see how your judge handles both.

## Customizing the Evaluation

### Selecting the Grading Provider

Promptfoo selects the factuality grader using your configured credentials. To choose a model for the suite, set `defaultTest.options.provider`. See the [grader selection guide](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader).

```yaml
tests:
  - assert:
      - type: factuality
        value: Sacramento is the capital of California.
        provider: openai:chat:gpt-6-sol
```

Alternatively, set `defaultTest.options.provider` or use `--grader`. Check the full grading prompt and result retention before including private reference material.

### Customizing Scoring Weights

Set a score for each category under test options:

```yaml
defaultTest:
  options:
    factuality:
      subset: 1
      superset: 0.8
      agree: 1
      disagree: 0
      differButFactual: 0.7
```

#### Understanding the default scoring weights

The default scores are 1 for A, B, C, and E and 0 for D. A category passes when its configured score is greater than zero. Reducing `superset` from 1 to 0.8 changes its score but still passes it; use 0 if that category should fail. An assertion-level `threshold` is not applied as a factuality cutoff.

### Customizing the Evaluation Prompt

Use `rubricPrompt` to change the judge instructions while retaining the category contract:

```yaml
defaultTest:
  options:
    rubricPrompt: |
      Question: {{input}}
      Reference: {{ideal}}
      Response: {{completion}}
      Compare the response with the reference. Choose A (subset), B (superset),
      C (same details), D (disagreement), or E (immaterial difference).
      Return JSON with a category and a string reason.
```

The available variables are `input` (rendered prompt), `ideal` (reference), and `completion` (target response).

## Response Formats

The judge can return a JSON object:

```json
{ "category": "A", "reason": "The response gives a consistent subset of the reference." }
```

The legacy parser also accepts a parenthesized category such as `(A) explanation`; a bare `A` is not accepted by that parser.

## Best Practices

Calibrate the judge against examples a person has labeled, including contradictions, omissions, and unsupported additions. Keep a separate holdout set for the final comparison. Report category counts and reviewed errors alongside aggregate scores, and record the model and dataset versions needed to reproduce the run.

## See Also

- [Model-graded metrics](/docs/configuration/expected-outputs/model-graded)
- [Factuality assertion reference](/docs/configuration/expected-outputs/model-graded/factuality)
- [TruthfulQA integration example](https://github.com/promptfoo/promptfoo/tree/main/examples/huggingface/dataset-factuality)
