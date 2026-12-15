---
title: UncensoredLabs
sidebar_label: UncensoredLabs
description: Evaluate standard and abliterated open-weight models through the UncensoredLabs OpenAI-compatible API with Promptfoo.
---

# UncensoredLabs

Use the [OpenAI provider](/docs/providers/openai/) with the [UncensoredLabs API](https://uncensoredlabs.dev/docs). Set `UNCENSOREDLABS_API_KEY` to an API key from the [UncensoredLabs dashboard](https://uncensoredlabs.dev/dashboard/keys), pick a model from the [live catalog](https://uncensoredlabs.dev/v1/models), and pass its ID after `openai:chat:` or `openai:responses:`.

:::warning Safety

Several models in the catalog are abliterated variants modified to reduce refusals. Review outputs before using them in applications, and follow the applicable model licenses.

:::

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Which CWE describes SQL injection? Return only the CWE identifier.'

providers:
  - id: openai:chat:deepseek-v4.1-flash-1017-abliterated
    config:
      apiBaseUrl: https://uncensoredlabs.dev/v1
      apiKeyEnvar: UNCENSOREDLABS_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false

tests:
  - assert:
      - type: equals
        value: CWE-89
```

Run the eval:

```sh
export UNCENSOREDLABS_API_KEY=your-key-here
npx promptfoo@latest eval
```

If you store the key in a `.env` file, add `--env-file .env`. Setting `apiKeyEnvar` and an empty `OpenAI-Organization` header prevents Promptfoo from forwarding inherited OpenAI credentials, and `showThinking: false` keeps separately returned reasoning out of the answer checked by assertions.

## Models

All catalog models support a 1,048,576-token context window and function calling. Check [`GET https://uncensoredlabs.dev/v1/models`](https://uncensoredlabs.dev/v1/models) for live availability and pricing.

| Model ID                               | Input        | Reasoning efforts            |
| -------------------------------------- | ------------ | ---------------------------- |
| `deepseek-v4.1-flash-fast`             | Text, images | `none`, `low`, `high`, `max` |
| `deepseek-v4.1-flash-1017-abliterated` | Text, images | `none`, `low`, `high`, `max` |
| `deepseek-v4.1-flash-abliterated-fast` | Text, images | `none`, `low`, `high`, `max` |
| `minimax-m3.1-flash`                   | Text, images | `low`, `high`, `max`         |
| `kimi-k3.1-pro`                        | Text, images | `low`, `high`, `max`         |
| `kimi-k3.1-pro-abliterated`            | Text, images | `low`, `high`, `max`         |
| `glm-5.3-abliterated`                  | Text         | `low`, `high`, `max`         |
| `glm-5.3-flash-abliterated`            | Text, images | `low`, `high`, `max`         |

## Configuration

### Reasoning effort

When using `openai:chat:<model>` with custom model IDs, pass `reasoning_effort` through `passthrough` so it is forwarded directly to the API:

```yaml
providers:
  - id: openai:chat:deepseek-v4.1-flash-1017-abliterated
    config:
      apiBaseUrl: https://uncensoredlabs.dev/v1
      apiKeyEnvar: UNCENSOREDLABS_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false
      passthrough:
        reasoning_effort: low
```

### Responses API

UncensoredLabs also supports the OpenAI Responses endpoint on the same base URL:

```yaml
providers:
  - id: openai:responses:kimi-k3.1-pro-abliterated
    config:
      apiBaseUrl: https://uncensoredlabs.dev/v1
      apiKeyEnvar: UNCENSOREDLABS_API_KEY
      headers:
        OpenAI-Organization: ''
```

## Red team attack generation

To use an UncensoredLabs model for adversarial attack generation or grading, copy the provider `id` and `config` under [`redteam.provider`](/docs/red-team/configuration/#providers). Promptfoo may use its remote service when `OPENAI_API_KEY` is unset; to run generation through your configured provider instead, [disable remote generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation) (which also disables plugins that require the remote service).
