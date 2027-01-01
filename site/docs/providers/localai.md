---
sidebar_label: LocalAI
description: 'Connect Promptfoo to LocalAI chat, completion, or embedding endpoints, set model parameters, and distinguish local inference from downloads and remote servers.'
---

# Local AI

LocalAI is an API wrapper for locally served models that is compatible with OpenAI. You can run LocalAI for compatibility with Llama, Alpaca, Vicuna, GPT4All, RedPajama, and many other models, primarily in the GGUF format (with some legacy ggml support).

Check the current [LocalAI model documentation](https://localai.io/docs/getting-started/models/) for compatible artifacts. Installing LocalAI and downloading models can use the network. A remote `LOCALAI_BASE_URL` receives the submitted prompt or embedding input; result persistence and Cloud sharing are separate.

Once you have LocalAI up and running, specify one of the following based on the model you have selected:

- `localai:chat:<model name>`, which invokes models using the
  [LocalAI chat completion endpoint](https://localai.io/features/text-generation/#chat-completions)
- `localai:completion:<model name>`, which invokes models using the
  [LocalAI completion endpoint](https://localai.io/features/text-generation/#completions)
- `localai:<model name>`, which defaults to chat-type model
- `localai:embeddings:<model name>` (or `localai:embedding:`), which invokes models using the
  [LocalAI embeddings endpoint](https://localai.io/features/embeddings/)

The model name is typically the filename of the `.gguf` file that you downloaded to set up the model in LocalAI. For example, `vicuna-13b-v1.5-q5_k_m.gguf`. LocalAI also has a `/models` endpoint to list models, which can be queried with `curl http://localhost:8080/v1/models`.

## Configuring parameters

The provider accepts two config options, `temperature` and `apiBaseUrl` (see
[`LocalAiCompletionOptions`](https://github.com/promptfoo/promptfoo/blob/main/src/providers/localai.ts)).
Any other key under `config:` is ignored. For example, using
[LocalAI's lunademo](https://localai.io/docs/getting-started/models/):

```yaml
providers:
  - id: localai:lunademo
    config:
      temperature: 0.5
```

Supported environment variables:

- `LOCALAI_BASE_URL` - defaults to `http://localhost:8080/v1`; a trailing slash is optional
- `LOCALAI_TEMPERATURE` - default sampling temperature. Defaults to 0.7.
- `REQUEST_TIMEOUT_MS` - maximum request time, in milliseconds. Defaults to 300000.

:::note
The provider sends only a `Content-Type` header, so it cannot authenticate to a LocalAI instance
that requires an API key. For a protected instance, use the
[OpenAI provider](/docs/providers/openai/) with `apiBaseUrl` and `apiKey` instead.
:::
