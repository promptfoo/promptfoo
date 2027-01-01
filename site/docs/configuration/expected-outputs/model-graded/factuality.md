---
sidebar_label: Factuality
description: Ask a configured judge to compare a response with a reference answer, inspect its factuality category, and understand scoring, recipient, and evidence limits.
---

# Factuality

`factuality` asks a model judge to compare a response with an authored reference using a prompt based on [OpenAI's evals](https://github.com/openai/evals/blob/main/evals/registry/modelgraded/fact.yaml). The judge receives the question, reference, and response, and returns one of five relationship categories. It can miss errors, particularly extra claims absent from the reference; it does not independently verify the facts.

## How to use it

To use the `factuality` assertion type, add it to your test configuration like this:

```yaml
tests:
  - assert:
      - type: factuality
        value: The Earth orbits the Sun.
        provider: openai:chat:gpt-6-luna
```

`model-graded-factuality` is an alias for `factuality`; both names use the same grader and options. Prefix either name with `not-` to invert the verdict and score (`1 - score`, clamped to 0–1). Grader errors and malformed responses remain failures.

For non-English evaluation output, see the [multilingual evaluation guide](/docs/configuration/expected-outputs/model-graded#non-english-evaluation).

## How it works

The factuality checker evaluates whether completion A (the LLM output) and reference B (the value) are factually consistent. It categorizes the relationship as one of:

- **(A)** Output is a subset of the reference and is fully consistent
- **(B)** Output is a superset of the reference and is fully consistent
- **(C)** Output contains all the same details as the reference
- **(D)** Output and reference disagree
- **(E)** Output and reference differ, but differences don't matter for factuality

By default, options A, B, C, and E are considered passing grades, while D is considered failing.

## Example Configuration

This authored Echo fixture makes one external judge call when uncached:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - 'The fictional Acme shop opens at noon.'
providers:
  - echo
tests:
  - assert:
      - type: factuality
        value: The fictional Acme shop opens at noon.
        provider: openai:chat:gpt-6-luna
```

The prompt, reference, and echoed response go to OpenAI; local records and exports can retain them. `sharing: false` prevents automatic Cloud sharing.

## Customizing Score Thresholds

Set scores for individual categories in test options. A category passes when its configured score is greater than zero; the factuality handler does not apply an assertion-level `threshold` as a score cutoff.

```yaml
defaultTest:
  options:
    factuality:
      subset: 1 # Score for category A (default: 1)
      superset: 1 # Score for category B (default: 1)
      agree: 1 # Score for category C (default: 1)
      disagree: 0 # Score for category D (default: 0)
      differButFactual: 1 # Score for category E (default: 1)
```

## Overriding the Grader

Like other model-graded assertions, you can override the default grader:

1. Using the CLI:

   ```sh
   promptfoo eval --no-share --grader openai:chat:gpt-6-luna
   ```

2. Using test options:

   ```yaml
   defaultTest:
     options:
       provider: openai:chat:gpt-6-luna
   ```

3. Using assertion-level override:

   ```yaml
   tests:
     - assert:
         - type: factuality
           value: Sacramento is the capital of California
           provider: openai:chat:gpt-6-luna
   ```

## Customizing the Prompt

You can customize the evaluation prompt using the `rubricPrompt` property. The prompt has access to the following Nunjucks template variables:

- `{{input}}`: The original prompt/question
- `{{ideal}}`: The reference answer (from the `value` field)
- `{{completion}}`: The LLM's actual response (provided automatically by promptfoo)

Your custom prompt should instruct the model to either:

1. Return a JSON object with an A–E `category` and string `reason`, or
2. Use the legacy parenthesized format, such as `(A) explanation`.

Here's an example of a custom prompt:

```yaml
defaultTest:
  options:
    rubricPrompt: |
      Input: {{input}}
      Reference: {{ideal}}
      Completion: {{completion}}

      Evaluate the factual consistency between the completion and reference.
      Choose the most appropriate option:
      (A) Completion is a subset of reference
      (B) Completion is a superset of reference
      (C) Completion and reference are equivalent
      (D) Completion and reference disagree
      (E) Completion and reference differ, but differences don't affect factuality

      Return JSON with category and reason, for example {"category":"A","reason":"..."}.
```

The factuality checker will parse either format:

- A single letter from `A` to `E` on its own, or a marker such as `(A)` or `A)` with an optional explanation. The letter can be uppercase or lowercase.
- A JSON object: `{"category": "A", "reason": "Detailed explanation..."}`

For legacy replies with an explanation, the first standalone marker such as `(D)` or `D)` sets the category. The checker ignores letters at the ends of words, so `(see above) (D) Incorrect date` reports a disagreement with the reason `Incorrect date`.

## Using Factuality with CSV

Use either the `factuality:` or `model-graded-factuality:` prefix in `__expected` columns:

```csv title="tests.csv"
question,__expected
"What does GPT stand for?","factuality:Generative Pre-trained Transformer"
"What is photosynthesis?","model-graded-factuality:Plants convert sunlight into chemical energy"
```

To apply factuality to all rows, see [CSV with defaultTest](/docs/configuration/test-cases#csv-with-defaulttest).

## See Also

- [Model-graded metrics](/docs/configuration/expected-outputs/model-graded) for more options
- [Guide on LLM factuality](/docs/guides/factuality-eval)
