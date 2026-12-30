---
title: GetAPI
sidebar_label: GetAPI
sidebar_position: 60
description: 'Use GetAPI with Promptfoo to evaluate OpenAI-compatible and native Anthropic Messages models with apiBaseUrl, prompt caching, and /v1/generation receipts.'
---

# GetAPI

[GetAPI](https://getapi.pro/) is a unified USD AI API gateway (`https://api.getapi.pro`) that exposes native upstream protocols without wrapper translation:

- **OpenAI-compatible Chat Completions and Responses** (`https://api.getapi.pro/v1`) for OpenAI, DeepSeek, Qwen, MiniMax, Kimi, and xAI text models
- **Anthropic native Messages** (`https://api.getapi.pro`, without `/v1`) preserving `5m`/`1h` prompt caching and extended thinking for Claude models

Because GetAPI speaks the native OpenAI and Anthropic wire formats, you can use it directly with Promptfoo's built-in `openai:chat:`, `openai:responses:`, and `anthropic:messages:` providers via `apiBaseUrl` and `apiKeyEnvar`—no custom plugin required.

## Setup

1. Create an API key at [getapi.pro/keys](https://getapi.pro/keys) (pay-as-you-go USD balance, no monthly subscription required).
2. Export the key in your shell or CI secret store:

```bash
export GETAPI_API_KEY="your-getapi-api-key"
```

Never print or log the value of `GETAPI_API_KEY` when debugging CI workflows; confirm only that the variable is configured or inspect HTTP status codes and response headers.

## Base URL Rules

| Protocol in Promptfoo        | `apiBaseUrl`                | Notes                                     |
| ---------------------------- | --------------------------- | ----------------------------------------- |
| `openai:chat:<model>`        | `https://api.getapi.pro/v1` | Standard OpenAI Chat Completions endpoint |
| `openai:responses:<model>`   | `https://api.getapi.pro/v1` | Preserves `30m`/`12h` prompt caching      |
| `anthropic:messages:<model>` | `https://api.getapi.pro`    | Do **not** append `/v1`                   |

Sending a Claude model (Anthropic-only on GetAPI) to `/v1/chat/completions` returns HTTP `400` rather than silently translating protocols. Check each model's supported `protocols` array in the keyless public catalog at [getapi.pro/api/public/catalog](https://getapi.pro/api/public/catalog).

## Basic Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  # OpenAI-compatible Chat Completions
  - id: openai:chat:openai/gpt-6-luna
    config:
      apiBaseUrl: https://api.getapi.pro/v1
      apiKeyEnvar: GETAPI_API_KEY
      headers:
        OpenAI-Organization: ''

  # OpenAI native Responses API
  - id: openai:responses:openai/gpt-6.3-astra
    config:
      apiBaseUrl: https://api.getapi.pro/v1
      apiKeyEnvar: GETAPI_API_KEY
      headers:
        OpenAI-Organization: ''

  # DeepSeek via OpenAI-compatible endpoint
  - id: openai:chat:deepseek/deepseek-v4.1-flash-1214
    config:
      apiBaseUrl: https://api.getapi.pro/v1
      apiKeyEnvar: GETAPI_API_KEY
      headers:
        OpenAI-Organization: ''

  # Anthropic native Messages API (no /v1 suffix on apiBaseUrl)
  - id: anthropic:messages:anthropic/claude-sonnet-5.6
    config:
      apiBaseUrl: https://api.getapi.pro
      apiKeyEnvar: GETAPI_API_KEY
      max_tokens: 1024
```

You can also inspect example model IDs and context limits from the live catalog before running an eval suite:

| Canonical Model ID                  | Context (tokens) | Promptfoo Provider                                            |
| ----------------------------------- | ---------------: | ------------------------------------------------------------- |
| `openai/gpt-6-luna`                 |          922,000 | `openai:chat:` or `openai:responses:`                         |
| `openai/gpt-6.3-astra`              |          922,000 | `openai:chat:` or `openai:responses:`                         |
| `deepseek/deepseek-v4.1-flash-1214` |        1,000,000 | `openai:chat:`                                                |
| `moonshotai/kimi-k3.1-pro`          |        1,000,000 | `openai:chat:`, `openai:responses:`, or `anthropic:messages:` |
| `minimax/minimax-m4`                |        1,000,000 | `openai:chat:`, `openai:responses:`, or `anthropic:messages:` |
| `anthropic/claude-sonnet-5.6`       |        1,000,000 | `anthropic:messages:`                                         |
| `anthropic/claude-opus-5.6`         |        1,000,000 | `anthropic:messages:`                                         |

Always check [getapi.pro/api/public/catalog](https://getapi.pro/api/public/catalog) for the current list of published model IDs, context windows, and protocol flags.

## Pricing and Per-Call Receipt Auditing

Live USD pricing changes independently of Promptfoo releases and is published without authentication at:

- [getapi.pro/pricing](https://getapi.pro/pricing) (human-readable table)
- [getapi.pro/api/public/pricing.json](https://getapi.pro/api/public/pricing.json) (machine-readable JSON)

Every successful inference response returns an `X-GetAPI-Generation-Id` header. You can audit the settled USD charge, input/output token counts, and cache hit tokens for CI spend verification by querying:

```bash
curl -sS \
  -H "Authorization: Bearer $GETAPI_API_KEY" \
  "https://api.getapi.pro/v1/generation?id=<generation-id>"
```

## Privacy and Troubleshooting

- **Zero prompt data retention**: text prompts and responses are not persisted for training or payload logging.
- **HTTP `400` protocol mismatch**: verify the model's `protocols` entry in `https://getapi.pro/api/public/catalog` and confirm `anthropic:messages:` uses `https://api.getapi.pro` without `/v1`.
- **HTTP `401` invalid key**: confirm `GETAPI_API_KEY` is exported in the process environment and matches an active key in [getapi.pro/keys](https://getapi.pro/keys).
- **HTTP `402` insufficient balance**: check the account USD balance or per-key spend limit.
- **Gateway status**: live health checks are available at [getapi.pro/status](https://getapi.pro/status).
