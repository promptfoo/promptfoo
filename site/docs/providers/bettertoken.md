---
title: BetterToken
description: Evaluate text and image models through BetterToken's unified OpenAI-compatible AI API gateway
sidebar_label: BetterToken
---

# BetterToken

The `bettertoken` provider connects promptfoo to [BetterToken](https://bettertoken.ai/en/), a paid AI API gateway for text, image, and video models behind one API key.

BetterToken exposes an OpenAI-compatible base URL (`https://bettertoken.ai/v1`) as well as a native Anthropic-compatible base URL (`https://bettertoken.ai`). Pricing is prepaid usage-based with optional monthly plans (no free tier).

## Setup

Set the `BETTERTOKEN_API_KEY` environment variable with your BetterToken API key:

```bash
export BETTERTOKEN_API_KEY=your_api_key_here
```

See the [BetterToken documentation](https://docs.bettertoken.ai/) for account setup and current model pricing.

You can also pass `config.apiKey` or select a custom environment variable with `config.apiKeyEnvar`. BetterToken does not fall back to `OPENAI_API_KEY` by default.

## Configuration

Use the following provider syntax:

```yaml
providers:
  - bettertoken:<type>:<model>
```

Supported `<type>` values:

- `chat` - `/v1/chat/completions`
- `completion` - `/v1/completions`
- `embedding` (or `embeddings`) - `/v1/embeddings`
- `image` - `/v1/images/generations`

Using `bettertoken:<model>` defaults to `chat`.

### Examples

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - bettertoken:claude-sonnet-5-6
  - bettertoken:chat:gpt-6.3-astra
  - bettertoken:chat:gemini-4-hydrogen
  - bettertoken:chat:deepseek-pro
  - bettertoken:image:gpt-image-2
```

To route through a custom proxy or mirror, override `apiBaseUrl`:

```yaml
providers:
  - id: bettertoken:chat:claude-sonnet-5-6
    config:
      apiBaseUrl: https://bettertoken.ai/v1
      temperature: 0.7
      max_tokens: 1000
```
