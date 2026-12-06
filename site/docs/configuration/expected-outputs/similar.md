---
sidebar_position: 55
description: Compare an output with reference text using cosine similarity, dot product, or Euclidean distance. Choose the embedding provider and metric-specific threshold.
---

# Similarity (embeddings)

`similar` compares an output with reference text using embeddings or a provider's similarity API. Choose a threshold for the metric and model you actually use; a high similarity score does not establish that an answer is correct. The default threshold is `0.75`.

This complete configuration uses Echo for the target and sends both the rendered output and reference text to OpenAI for embedding. Each uncached comparison needs two embedding requests; a provider with a direct similarity API can instead receive both strings in one request.

```yaml
prompts:
  - 'A cat is on the mat.'
providers:
  - echo
tests:
  - assert:
      - type: similar
        value: 'A cat sits on a mat.'
        threshold: 0.8
        provider: openai:embedding:text-embedding-3-small
```

Run a trusted fixture with `promptfoo eval -c promptfooconfig.yaml --no-share --no-write`. This avoids sharing or writing evaluation results; embedding requests and any configured cache are separate.

For multiple references, `similar` passes when any comparison passes. `not-similar` requires every comparison to pass its inverse check. The positive and inverse comparisons both accept equality at the threshold, within a small floating-point tolerance, so they are not exact logical complements:

```yaml title="Assertion fragment"
assert:
  - type: not-similar
    value:
      - 'First unwanted response'
      - 'Second unwanted response'
    threshold: 0.8
    provider: openai:embedding:text-embedding-3-small
```

A provider or embedding failure is not evidence of dissimilarity. A positive array can hide a failed comparison behind a later passing reference or a generic failure reason. Use separate assertions and provider diagnostics or request counts when every comparison matters; aggregate thresholds and zero weight can also hide failures.

## Similarity Metrics

The assertion type selects the metric. `similar` and `similar:cosine` both use cosine similarity.

### Cosine Similarity (default)

Cosine similarity compares vector direction and ranges from `-1` to `1` for valid nonzero vectors. Higher values are more similar. The assertion passes at or above the threshold; `not-similar:cosine` passes at or below it, subject to tolerance.

```yaml title="Assertion fragment"
assert:
  - type: similar:cosine
    value: 'The expected output'
    threshold: 0.8
```

The score is the raw cosine value, or `1 - cosine` for the inverse. Negative scores and scores above `1` are possible.

### Dot Product

The dot product depends on both vector direction and magnitude and is unbounded. It equals cosine similarity only for unit-normalized vectors. Use it when the embedding model or retrieval system is calibrated for dot product.

```yaml title="Assertion fragment"
assert:
  - type: similar:dot
    value: 'The expected output'
    threshold: 0.8
```

The score is the raw dot product, or `1 - dot product` for the inverse. The threshold is a minimum for the positive check and a maximum for the inverse, within tolerance.

### Euclidean Distance

Euclidean distance is nonnegative; lower values indicate closer vectors. Its threshold is a maximum distance for the positive check and a minimum distance for the inverse.

```yaml title="Assertion fragment"
assert:
  - type: similar:euclidean
    value: 'The expected output'
    threshold: 0.5
```

The positive score is `1 / (1 + distance)` and the inverse score is `1 - 1 / (1 + distance)`. The threshold still compares the raw distance. A non-finite metric fails with score `0`.

:::note
[Weighted averaging](/docs/configuration/expected-outputs#weighted-assertions) does not put metrics on a common scale. A named metric with `weight: 0` records the score without affecting the quality verdict, but it can also hide a failed similarity request. Inspect errors separately.

```yaml title="Assertion fragment"
assert:
  - type: similar
    value: 'The expected output'
    metric: raw_cosine
    weight: 0
```

:::

## Overriding the provider

The default embedding provider depends on the configured credentials and provider defaults. Set an explicit provider when the recipient or model matters:

```yaml title="Test fragment"
defaultTest:
  options:
    provider:
      embedding:
        id: openai:embedding:text-embedding-3-small
tests:
  - assert:
      - type: similar
        value: 'Hello world'
```

An `assertion.provider` overrides the test's grading provider for that assertion. In red-team mode, cosine similarity may use Promptfoo's hosted grading route before the configured embedding provider is selected. Verify the effective route before using private text.
