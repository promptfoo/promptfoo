---
title: n1n
description: Connect n1n's OpenAI-compatible chat API to Promptfoo using a dedicated API key, explicit endpoint, model selection, and a runnable evaluation example.
sidebar_position: 60
---

Use n1n with the [OpenAI-compatible provider](/docs/providers/openai/):

```yaml
providers:
  - id: openai:chat:gpt-4o
    config:
      apiBaseUrl: https://api.n1n.ai/v1
      apiKeyEnvar: N1N_API_KEY
      headers:
        OpenAI-Organization: ''
```

Set `N1N_API_KEY` to your n1n key. The empty header prevents forwarding your `OPENAI_ORGANIZATION` value. The `openai:chat:` prefix selects Chat Completions. Replace `gpt-4o` with a model enabled for your account and check the base URL against [n1n's integration guide](https://explore.n1n.ai/blog/running-claude-code-cursor-codex-cli-single-api-key-2026-10-08).

Try the complete example:

```sh
npx promptfoo@latest init --example provider-n1n
cd provider-n1n
export N1N_API_KEY=your_n1n_key
npx promptfoo@latest eval -o results.json
```

Requests use n1n credits. Built-in cost estimates may use the model vendor's rates. For [custom pricing](/docs/providers/#overriding-pricing), set `config.inputCost` and `config.outputCost` in USD per token. Use `config.cost` for a single shared rate.

For separate image, audio, or video endpoints, configure the [HTTP provider](/docs/providers/http/) for the endpoint's request and response format.
