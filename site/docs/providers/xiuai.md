---
title: XiuAI
sidebar_label: XiuAI
description: 'Configure XiuAI for OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages in Promptfoo.'
---

# XiuAI

The [XiuAI](https://xiu.ai) provider supports three API formats. Choose a route supported by your model and API key.

- `xiuai:<model>` or `xiuai:chat:<model>` — native OpenAI Chat Completions (`/v1/chat/completions`)
- `xiuai:responses:<model>` — native OpenAI Responses API (`/v1/responses`)
- `xiuai:messages:<model>` — native Anthropic Messages API (`/v1/messages`)

By default, these routes use `XIUAI_API_KEY` and `XIUAI_API_BASE_URL` instead of the OpenAI or Anthropic API key and base URL settings.

:::warning Uncensored Models

Hosted `-uncensored` models are modified to reduce refusals. Review outputs carefully before using them in applications and follow each upstream model's license.

:::

## Setup

1. Follow the [XiuAI quickstart](https://docs.xiu.ai/en/router/quickstart/) to create an API key. For Claude, enable **Allow non-Claude Code clients** on the key.
2. Export `XIUAI_API_KEY` in your shell, or configure `apiKey` / `apiKeyEnvar` per provider:

```sh
export XIUAI_API_KEY=your_api_key_here
```

## Environment Variables

| Variable             | Description                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `XIUAI_API_KEY`      | API key sent to XiuAI. Required unless `apiKey` or `apiKeyEnvar` is set in provider config.                              |
| `XIUAI_API_BASE_URL` | Optional base URL override. Defaults to `https://router-api.xiu.ai/v1` (trailing `/v1` stripped for Anthropic Messages). |

Provider config values take precedence over environment variables. Setting `XIUAI_API_KEY: ''` or `XIUAI_API_BASE_URL: ''` in a scoped environment masks inherited values.

## Models

Check [Models and pricing](https://xiu.ai/pricing) and the [uncensored model catalog](https://xiu.ai/uncensored). Replace the example IDs below with models available to your key.

Common examples across model families:

| Protocol & Provider ID                 | Upstream API           | Typical Use Case                              |
| -------------------------------------- | ---------------------- | --------------------------------------------- |
| `xiuai:deepseek-v4.1-flash-1214`       | `/v1/chat/completions` | Chat completion evaluation                    |
| `xiuai:deepseek-v4.1-flash-uncensored` | `/v1/chat/completions` | Hosted uncensored model evals and red-teaming |
| `xiuai:glm-5.3-uncensored`             | `/v1/chat/completions` | Hosted uncensored general-purpose evaluation  |
| `xiuai:qwen4-35b-a3b-uncensored`       | `/v1/chat/completions` | Hosted uncensored model evaluation            |
| `xiuai:responses:gpt-6-luna`           | `/v1/responses`        | Native OpenAI Responses API evaluation        |
| `xiuai:messages:claude-sonnet-5`       | `/v1/messages`         | Anthropic Messages evaluation                 |

## Basic Configuration

Compare models across all three native protocols with a single `XIUAI_API_KEY`:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{question}}'

providers:
  - id: xiuai:deepseek-v4.1-flash-1214
    config:
      temperature: 0.2
      max_tokens: 1024

  - id: xiuai:responses:gpt-6-luna
    config:
      max_output_tokens: 1024

  - id: xiuai:messages:claude-sonnet-5
    config:
      max_tokens: 1024

tests:
  - vars:
      question: 'Which CWE describes SQL injection? Return only the CWE identifier.'
    assert:
      - type: equals
        value: CWE-89
```

Chat and Responses providers inherit options from the [OpenAI provider](/docs/providers/openai/); Messages providers inherit options from the [Anthropic provider](/docs/providers/anthropic/).

### Custom Base URL or Key Variable

Override `apiBaseUrl` or `apiKeyEnvar` per provider without affecting other providers in the same eval:

```yaml
providers:
  - id: xiuai:messages:claude-sonnet-5
    config:
      apiBaseUrl: https://proxy.example.com/xiuai/v1
      apiKeyEnvar: MY_XIUAI_KEY
      max_tokens: 1024
```

## Using Uncensored Models for Local Red-Teaming

When running [local red-team prompt generation](/docs/red-team/configuration/#providers), aligned models may refuse to synthesize adversarial test cases. You can point `redteam.provider` at a hosted XiuAI uncensored model and disable remote generation ([details](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation)):

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
targets:
  - id: xiuai:messages:claude-sonnet-5

redteam:
  provider: xiuai:deepseek-v4.1-flash-uncensored
  plugins:
    - prompt-extraction
    - pii:direct
```

```sh
export XIUAI_API_KEY=your_api_key_here
export PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true
promptfoo redteam run
```

## Data Handling & Verification

- Review the [XiuAI privacy policy](https://xiu.ai/privacy) before sending evaluation data.
- See [API verification](https://xiu.ai/verify) for verification results and [xiuai-labs/api-verify](https://github.com/xiuai-labs/api-verify) for the open-source tool.

## Example

The example configuration is in `examples/provider-xiuai/promptfooconfig.yaml` in the Promptfoo source tree.
