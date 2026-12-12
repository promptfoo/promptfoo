---
title: XiuAI
sidebar_label: XiuAI
description: 'Evaluate frontier closed-source, open-weight, and hosted uncensored models through XiuAI using native OpenAI Chat, OpenAI Responses, and Anthropic Messages protocols with one API key.'
---

# XiuAI

[XiuAI](https://xiu.ai) (operated by XiuLab Inc) is a managed multi-protocol LLM API gateway serving frontier closed-source, open-weight, and hosted uncensored models through one API key and native protocol pass-through:

- `xiuai:<model>` or `xiuai:chat:<model>` — native OpenAI Chat Completions (`/v1/chat/completions`)
- `xiuai:responses:<model>` — native OpenAI Responses API (`/v1/responses`)
- `xiuai:messages:<model>` — native Anthropic Messages API (`/v1/messages`, preserving thinking blocks, prompt caching, and native tool schemas)

Each route isolates credentials and host configuration from your ambient `OPENAI_*` and `ANTHROPIC_*` environment variables so you can evaluate across protocols side by side without header or key bleed.

:::warning Uncensored Models

Hosted `-uncensored` models are modified to reduce refusals. Review outputs carefully before using them in applications and follow each upstream model's license.

:::

## Setup

1. Create an API key in the [XiuAI console](https://router.xiu.ai/console).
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

See the live catalog on [XiuAI Pricing](https://xiu.ai/pricing), the [hosted uncensored catalog](https://xiu.ai/uncensored), or the unauthenticated JSON endpoint `GET https://router.xiu.ai/api/pricing`.

Common examples across model families:

| Protocol & Provider ID                 | Upstream API           | Typical Use Case                                         |
| -------------------------------------- | ---------------------- | -------------------------------------------------------- |
| `xiuai:deepseek-v4-pro`                | `/v1/chat/completions` | Open-weight reasoning and coding evals                   |
| `xiuai:deepseek-v4.1-flash-uncensored` | `/v1/chat/completions` | Hosted uncensored model evals and red-teaming            |
| `xiuai:glm-5.3-uncensored`             | `/v1/chat/completions` | Hosted uncensored general-purpose evaluation             |
| `xiuai:qwen4-35b-a3b-uncensored`       | `/v1/chat/completions` | Fast hosted uncensored MoE model                         |
| `xiuai:responses:gpt-6-luna`           | `/v1/responses`        | Native OpenAI Responses API evaluation                   |
| `xiuai:messages:claude-sonnet-5`       | `/v1/messages`         | Native Anthropic Messages API with tool/thinking support |

## Basic Configuration

Compare models across all three native protocols with a single `XIUAI_API_KEY`:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{question}}'

providers:
  - id: xiuai:deepseek-v4-pro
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
npx promptfoo@latest redteam run
```

## Data Handling & Verification

- **Zero Data Retention (ZDR) by default**: XiuAI does not log prompt or response content by default and does not use customer API traffic for training. See the [privacy policy](https://xiu.ai/privacy), [terms of service](https://xiu.ai/terms), and [trust center](https://xiu.ai/trust).
- **Live status & route verification**: Public 5-minute probes are published at [status.xiu.ai](https://status.xiu.ai/), and native endpoint/pass-through behavior can be checked with the MIT-licensed CLI [xiuai-labs/api-route-check](https://github.com/xiuai-labs/api-route-check).

## Example

See [examples/provider-xiuai](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-xiuai) for a runnable multi-protocol evaluation config.
