---
sidebar_label: Voyage AI
description: 'Use Voyage AI embeddings to compare a target response with a reference in Promptfoo similarity assertions, with explicit credential and destination controls.'
---

# Voyage AI

[Voyage AI](https://www.voyageai.com/) provides [text embeddings](https://docs.voyageai.com/docs/embeddings). Promptfoo calls its `/embeddings` endpoint for similarity assertions. Examples include `voyage-4-large`, `voyage-4`, `voyage-4-lite`, and `voyage-code-4`. The provider does not call Voyage's separate multimodal or contextualized embedding endpoints.

Set `VOYAGE_API_KEY` in the environment. This complete example has one local Echo target and compares its output with the reference through Voyage. An uncached comparison ordinarily sends two embedding inputs to Voyage: the output and the reference. A cosine similarity threshold is not a factual-correctness test.

```yaml title="promptfooconfig.yaml"
prompts:
  - Photosynthesis converts light to chemical energy in plants.
providers:
  - echo
tests:
  - assert:
      - type: similar
        value: Plants use light to make chemical energy.
        threshold: 0.8
        provider: voyage:voyage-4-large
```

Run `npx promptfoo@latest eval --no-share`. Results may still be cached or written to the local eval database.

You can enable it for every similarity comparison using the `defaultTest` property:

```yaml
defaultTest:
  options:
    provider:
      embedding: voyage:voyage-4-large
```

For the official Voyage origin, you can select a credential variable explicitly:

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: voyage:voyage-4-large
        config:
          apiKeyEnvar: MY_VOYAGE_KEY
```

`apiBaseUrl` and `VOYAGE_API_BASE_URL` change the credential recipient. The current provider falls back to ambient `VOYAGE_API_KEY` if a selected `apiKeyEnvar` is absent, and follows redirects; a custom header can also override Authorization. Verify the selected variable and destination before running, and do not use these overrides with an unrelated ambient key.

Set `input_type` (`query` or `document`), `output_dimension`, and `truncation` under `config`.
Use `truncation: false` to reject inputs that exceed the context window.
Similarity assertions use the same options for both texts. See the [Voyage API](https://docs.voyageai.com/reference/embeddings-api) for defaults and supported dimensions.
