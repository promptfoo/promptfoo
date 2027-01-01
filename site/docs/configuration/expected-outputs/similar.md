---
sidebar_position: 55
description: Calculate semantic similarity scores between actual and expected outputs using advanced embedding models and multiple distance metrics
---

# Similarity (embeddings)

The `similar` assertion checks if an embedding of the LLM's output
is semantically similar to the expected value,
using a configurable similarity or distance metric with a threshold.

Thresholds use the raw metric value. An exact match at the threshold passes `similar` and fails `not-similar`. For cosine similarity and dot product, the assertion score is that value, or `1 - similarity` for `not-similar`. Negative scores and scores above 1 are preserved.

Embeddings must be non-empty arrays of finite numbers with matching dimensions. Invalid embeddings or a non-finite result (`NaN` or infinity) fail the assertion with score 0, including for `not-similar`.

Promptfoo uses the same embedding provider for the expected and actual text. With OpenAI defaults it uses `text-embedding-3-large`. With a Gemini API key and Google AI Studio defaults it uses `google:embedding:gemini-embedding-001`.

When the default text provider has no embedding model, Promptfoo looks for an Azure embedding deployment with credentials, then a Gemini, Mistral, or Voyage API key, then Google Cloud Application Default Credentials. The final fallback is OpenAI and requires its own API key. For example, with Anthropic and Voyage keys, Claude grades text and Voyage computes similarity.

For Vertex embeddings, set `GOOGLE_APPLICATION_CREDENTIALS` in the suite's `env` to select a credential file. Promptfoo checks that file when choosing the default and uses its account for both vectors. [Vertex authentication](/docs/providers/vertex#setup-and-authentication)

Example:

```yaml
assert:
  - type: similar
    value: 'The expected output'
    threshold: 0.8
```

If you provide an array of values, the test will pass if it is similar to at least one of them:

```yaml
assert:
  - type: similar
    value:
      - The expected output
      - Expected output
      - file://my_expected_output.txt
    threshold: 0.8
```

With an array, `not-similar` passes only when the output is dissimilar to **every** value. Both assertions stop at the first match and include token usage for every comparison made. If the provider returns an error for a value, the remaining values are still compared. Without a match, the assertion then fails and its reason names that error; the score of `similar` is still that of the closest value.

At the threshold, `similar` passes and `not-similar` fails, including for Euclidean distance. The inverse uses the same floating-point tolerance as the positive comparison. Non-finite similarity or distance results fail both assertions.

## Similarity Metrics

You can specify which metric to use by including it in the assertion type. The default is `similar` (cosine similarity).

### Cosine Similarity (default)

Measures the cosine of the angle between two vectors. Range: -1 to 1 (higher is more similar), though text embeddings typically produce values between 0 and 1.

```yaml
assert:
  # Default - uses cosine similarity
  - type: similar
    value: 'The expected output'
    threshold: 0.8

  # Explicit cosine
  - type: similar:cosine
    value: 'The expected output'
    threshold: 0.8
```

**When to use:** Best for semantic similarity where you care about the direction of the embedding vector, not its magnitude. This is the industry standard for embeddings.

### Dot Product

Computes the dot product of two vectors. Range: unbounded (higher is more similar). For unit-normalized embeddings, it equals cosine similarity and ranges from -1 to 1.

```yaml
assert:
  - type: similar:dot
    value: 'The expected output'
    threshold: 0.8
```

**When to use:** Useful when you want to match the metric used in your production vector database (many use dot product for performance).

### Euclidean Distance

Computes the straight-line distance between two vectors. Range: 0 to ∞ (lower is more similar).

```yaml
assert:
  - type: similar:euclidean
    value: 'The expected output'
    threshold: 0.5 # Maximum distance threshold
```

**When to use:** When you care about both the angle and magnitude differences between vectors. Note that the threshold represents the _maximum_ distance (not minimum similarity), so lower values are stricter.

The assertion score is `1 / (1 + distance)`, or `1 - 1 / (1 + distance)` for `not-similar:euclidean`. The threshold still uses the raw distance.

:::note
[Weighted averaging](/docs/configuration/expected-outputs#weighted-assertions) does not put different metrics on a common scale. To record similarity for analysis without affecting the test's score or pass/fail result, give it a named metric and zero weight:

```yaml
assert:
  - type: similar
    value: 'The expected output'
    metric: raw_cosine
    weight: 0
```

The named metric retains the signed cosine value. Use [custom assertion scoring](/docs/configuration/expected-outputs#custom-assertion-scoring) when you want to transform or combine metrics on an explicitly chosen scale.
:::

## Overriding the provider

Pin the embedding model when comparing scores across runs or using stored vectors. You can set it for the test suite, a test, or an assertion.

1. Use `test.options` or `defaultTest.options` to override the provider across the entire test suite. For example:

   ```yaml
   defaultTest:
     options:
       provider:
         embedding:
           id: azureopenai:embedding:text-embedding-ada-002
           config:
             apiHost: xxx.openai.azure.com
   tests:
     - assert:
         - type: similar
           value: Hello world
   ```

2. Set `assertion.provider` on a per-assertion basis. For example:

   ```yaml
   tests:
     - assert:
         - type: similar
           value: Hello world
           provider: huggingface:sentence-similarity:sentence-transformers/all-MiniLM-L6-v2
   ```
