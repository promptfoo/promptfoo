---
sidebar_label: llamafile
description: 'Connect Promptfoo to a loopback llamafile server, scope its dummy credential, and distinguish local inference from model downloads and evaluation storage.'
---

# llamafile

Llamafile has an [OpenAI-compatible HTTP endpoint](https://github.com/Mozilla-Ocho/llamafile?tab=readme-ov-file#json-api-quickstart), so you can override the [OpenAI provider](/docs/providers/openai/) to talk to your llamafile server.

To use llamafile in your eval, set the `apiBaseUrl` variable to `http://127.0.0.1:8080/v1` (or wherever you're hosting llamafile).

Here's an example config that uses the server model name `LLaMA_CPP` for chat completions:

```yaml
providers:
  - id: openai:chat:LLaMA_CPP
    config:
      apiBaseUrl: http://127.0.0.1:8080/v1
      apiKey: local-placeholder # Use your server key if authentication is enabled
```

Keep the URL and dummy key scoped to this provider rather than setting global OpenAI variables, which can affect unrelated providers. Unset unrelated `OPENAI_ORGANIZATION` before using the shared adapter. Downloading a llamafile or model artifact may use the network, and eval results can still be persisted or shared; pass `--no-share` when needed.
