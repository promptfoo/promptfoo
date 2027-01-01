---
title: Otari
sidebar_label: Otari
sidebar_position: 60
description: "Use Promptfoo to evaluate models through Otari, Mozilla.ai's open-source LLM gateway, hosted on otari.ai or self-hosted, with the OpenAI provider and apiBaseUrl"
---

# Otari

[Otari](https://github.com/mozilla-ai/otari) is an open-source, OpenAI-compatible LLM gateway from Mozilla.ai that adds API keys, budgets, usage tracking, and routing in front of many model providers. Use the [OpenAI provider](/docs/providers/openai/) with `apiBaseUrl` set to the gateway's `/api/v1` root:

```yaml
providers:
  - id: openai:chat:openai:gpt-6.1-sol
    config:
      apiBaseUrl: https://api.otari.ai/api/v1
      apiKeyEnvar: OTARI_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
```

Use the endpoint for your workspace. The example targets the US gateway. For an EU account, replace `apiBaseUrl` with `https://eu.api.otari.ai/api/v1`. For a self-hosted gateway, use `https://<your-host>/api/v1`. See the [Otari quickstart](https://docs.otari.ai/getting-started/quickstart).

Copy a model selector from your workspace after `openai:chat:`. Otari accepts a pinned `provider:model` such as `openai:gpt-6.1-sol` or a configured alias such as `support-agent`. Promptfoo preserves the inner colon.

`omitDefaults: true` skips the default temperature and output limit when the selector hides the underlying model's capabilities. Explicit settings and environment overrides still apply. The empty organization header keeps an inherited `OPENAI_ORGANIZATION` value off the request.
