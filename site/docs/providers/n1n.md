---
title: n1n
description: Connect n1n's OpenAI-compatible chat API to promptfoo using a dedicated API key, explicit endpoint, model selection, and a runnable evaluation example.
---

Use n1n with the [OpenAI-compatible provider](/docs/providers/openai/):

```yaml
providers:
  - id: openai:chat:gpt-4o
    label: n1n-gpt-4o
    config:
      apiBaseUrl: https://api.n1n.ai/v1
      apiKeyEnvar: N1N_API_KEY
```

Set `N1N_API_KEY` to your gateway key. An OpenAI key is not required. The explicit `openai:chat:` prefix selects Chat Completions; the model ID after that prefix is sent to n1n. Choose a model enabled for your account and verify the base URL against [n1n's integration guide](https://explore.n1n.ai/blog/running-claude-code-cursor-codex-cli-single-api-key-2026-10-08).

Try the complete example:

```sh
npx promptfoo@latest init --example provider-n1n
cd provider-n1n
export N1N_API_KEY=your_n1n_key
npx promptfoo@latest eval --no-cache -o results.json
```

API requests consume n1n credits. Built-in model cost estimates may use original-vendor rates; configure explicit `cost` rates for your gateway pricing. This configuration covers chat, not separate image, audio or video APIs. For those endpoints, configure the [HTTP provider](/docs/providers/http/) according to the gateway's API contract.
