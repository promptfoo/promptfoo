---
title: Jarbird
sidebar_label: Jarbird
description: 'Use Jarbird with Promptfoo to evaluate OpenRouter-compatible Claude and GPT models via apiBaseUrl, isolate ZDR evals, and audit CI eval spend.'
---

# Jarbird

[Jarbird](https://jarbird.com/) is an OpenRouter-compatible, cache-aware LLM API router (`https://jarbird.com/api/v1`) serving synchronous OpenAI-compatible Chat Completions (`POST /api/v1/chat/completions`) for Claude, GPT, and Gemini text models. Eligible non-PII requests route to audited lower-cost relays at `0%` beta markup, capped at OpenRouter list prices.

Because Jarbird implements the OpenRouter / OpenAI Chat Completions format, you can use it directly in Promptfoo with the built-in `openrouter:` or `openai:chat:` providers by setting `apiBaseUrl: https://jarbird.com/api/v1`—no custom plugin required.

## Setup

1. Create an API key at [jarbird.com/app/signup](https://jarbird.com/app/signup) (free starter credits are claimable in the dashboard within 7 days of signup, and accounts fund with prepaid USDC/USDT top-ups from `$1` minimum on Base, Polygon, or Arbitrum at `0%` deposit fee).
2. Export your API key:

```bash
export JARBIRD_API_KEY="jb_..."
```

## Popular Models

Check the full live catalog and admitted relay spreads (keyless) at [jarbird.com/compare/](https://jarbird.com/compare/) or `GET https://jarbird.com/api/v1/models?limit=1000`. Common synchronous model IDs:

| Model ID | Notes |
| --- | --- |
| `anthropic/claude-opus-5.6` | Anthropic flagship reasoning and coding model. |
| `anthropic/claude-sonnet-5.6` | Balanced speed and quality for CI evals. |
| `anthropic/claude-opus-5.5` | Prior-generation Claude Opus. |
| `anthropic/claude-sonnet-5.5` | Prior-generation Claude Sonnet. |
| `openai/gpt-6.3-astra` | OpenAI flagship reasoning model (note `>272K` context tier pricing). |
| `openai/gpt-6.1-sol` | Mid-tier OpenAI chat model. |

## Basic Configuration (Non-PII Synthetic Benchmarks)

Use the built-in `openrouter:` provider with `apiBaseUrl: https://jarbird.com/api/v1` and `apiKeyEnvar: JARBIRD_API_KEY`.

:::caution Non-sensitive fixtures only
By default, Promptfoo sends every test case without a `providers` selector to **all** providers listed in `providers:`. Keep side-by-side Spot vs. ZDR comparisons strictly on non-sensitive synthetic fixtures. For sensitive or PII fixtures, use a dedicated ZDR-only config or explicit per-test `providers` filtering as shown in [Isolating Sensitive Fixtures (ZDR-Only)](#isolating-sensitive-fixtures-zdr-only).
:::

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Jarbird Spot vs. ZDR comparison on non-sensitive synthetic fixtures

providers:
  # Standard non-PII CI lane: routes to admitted discount relays (0% beta markup, capped at list)
  - id: openrouter:anthropic/claude-sonnet-5.6
    label: Jarbird Spot (non-PII synthetic)
    config:
      apiBaseUrl: https://jarbird.com/api/v1
      apiKeyEnvar: JARBIRD_API_KEY
      temperature: 0
      max_tokens: 512

  # ZDR comparison lane: bypasses discount relays (OpenRouter list price)
  - id: openrouter:anthropic/claude-sonnet-5.6
    label: Jarbird ZDR (synthetic comparison)
    config:
      apiBaseUrl: https://jarbird.com/api/v1
      apiKeyEnvar: JARBIRD_API_KEY
      temperature: 0
      max_tokens: 512
      provider:
        zdr: true

prompts:
  - 'Classify the HTTP status code {{code}} as one snake_case label: informational, success, redirect, client_error, or server_error.'

# Non-sensitive synthetic fixtures only (sent to every configured provider)
tests:
  - vars:
      code: '404'
    assert:
      - type: equals
        value: client_error
  - vars:
      code: '503'
    assert:
      - type: equals
        value: server_error
```

You can also use `openai:chat:<model>` with the same `apiBaseUrl: https://jarbird.com/api/v1` and `apiKeyEnvar: JARBIRD_API_KEY` settings when you do not need OpenRouter-specific `provider` routing fields.

## Isolating Sensitive Fixtures (ZDR-Only)

Ordinary discount relays can observe and may log prompts and completions. Never place sensitive or PII test cases in an unfiltered config that includes a Spot provider.

### Option 1 (Recommended): Separate ZDR-Only Config

Keep sensitive fixtures in a dedicated `promptfooconfig.zdr.yaml` where every provider sets `provider: { zdr: true }` and no Spot provider is configured:

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Jarbird ZDR-only eval for sensitive fixtures

providers:
  - id: openrouter:anthropic/claude-opus-5.6
    label: Jarbird ZDR
    config:
      apiBaseUrl: https://jarbird.com/api/v1
      apiKeyEnvar: JARBIRD_API_KEY
      temperature: 0
      max_tokens: 512
      provider:
        zdr: true

prompts:
  - 'Redact all email addresses and return only the cleaned support note: {{note}}'

tests:
  - vars:
      note: 'Contact customer@example.com about invoice #1042.'
    assert:
      - type: not-contains
        value: customer@example.com
```

### Option 2: Per-Test `providers` Selector

If you share a single config file, restrict sensitive test cases to the ZDR provider label using the per-test `providers` selector so they are never sent to the Spot provider:

```yaml
tests:
  # Public synthetic fixture: runs on the Spot lane only
  - providers:
      - 'Jarbird Spot (non-PII synthetic)'
    vars:
      code: '404'
    assert:
      - type: equals
        value: client_error

  # Sensitive fixture: pinned exclusively to the ZDR provider
  - providers:
      - 'Jarbird ZDR (synthetic comparison)'
    vars:
      code: '503'
    assert:
      - type: equals
        value: server_error
```

## Privacy, Failover, and Pricing Notes

- **Relay visibility & ZDR:** Ordinary discount relays can observe and may log prompts and completions. Do not send private PII, secrets, or regulated fixtures over standard discount relays—pass `provider: { zdr: true }` to route sensitive evals via Zero Data Retention at OpenRouter list price, or run against a direct vendor API. See [jarbird.com/safety/](https://jarbird.com/safety/).
- **Endpoint scope:** Jarbird serves synchronous OpenAI-compatible Chat Completions (`POST /api/v1/chat/completions`). It does not serve Anthropic `/v1/messages` or `/api/v1/responses`, and `:batch` SKUs are excluded from synchronous chat calls.
- **Failover boundary:** Automatic relay failover applies **before streaming starts**.
- **List-price cap & prompt caching:** If no qualifying below-list relay route is admitted for a model, Jarbird caps billing at OpenRouter list price (`0%` beta markup). For workloads with high warm cache-read ratios on a single pinned upstream, check cache break-even at [jarbird.com/pricing/prompt-caching/](https://jarbird.com/pricing/prompt-caching/).

## Runnable Examples

Complete, offline-tested Promptfoo configs and cost-threshold examples are maintained in the open-source companion repo:

- [Promptfoo cost threshold example](https://github.com/elevenyellow/openrouter-vs-jarbird-live/tree/main/examples/promptfoo)
- [Promptfoo spot + ZDR cookbook](https://github.com/elevenyellow/openrouter-vs-jarbird-live/tree/main/integrations/promptfoo)
