---
title: GetAPI
sidebar_label: GetAPI
sidebar_position: 60
description: 'Compare GetAPI models with the OpenAI and Anthropic providers in Promptfoo. Choose the base URL for each protocol and check a receipt for an individual call.'
---

# GetAPI

Use [GetAPI's native endpoints](https://getapi.pro/docs/api/protocols) with the [OpenAI](/docs/providers/openai/#connection-settings) and [Anthropic](/docs/providers/anthropic/) providers.

## Setup

Set `GETAPI_API_KEY` to a dedicated GetAPI key in your environment. The example sends one synthetic question to three models. Remove any routes you don't want to pay for.

## Base URL Rules

Use `https://api.getapi.pro/v1` for OpenAI Chat Completions and Responses. For Anthropic Messages, use `https://api.getapi.pro` because the Anthropic client appends `/v1/messages`.

## Basic Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'What is the capital of France?'

providers:
  - id: openai:chat:openai/gpt-6-luna
    config: &openai
      apiBaseUrl: https://api.getapi.pro/v1
      apiKeyEnvar: GETAPI_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      showThinking: false
  - id: openai:responses:openai/gpt-6.3-astra
    config: *openai
  - id: anthropic:messages:anthropic/claude-sonnet-5.6
    env:
      ANTHROPIC_CUSTOM_HEADERS: ''
    config:
      apiBaseUrl: https://api.getapi.pro
      apiKeyEnvar: GETAPI_API_KEY
      showThinking: false

tests:
  - assert:
      - type: icontains
        value: Paris
```

Run `npx promptfoo@latest eval --no-cache`. The empty overrides keep your OpenAI organization and inherited Anthropic headers out of gateway requests.

## Pricing and Per-Call Receipt Auditing

For OpenAI requests, look for `x-getapi-generation-id` in the response metadata headers and use it with [GetAPI's receipt endpoint](https://getapi.pro/docs/guides/verify-authenticity) to check billed tokens and cost. The Anthropic provider does not expose this header in its result.

## Privacy and Troubleshooting

Review the gateway's data policies before sending private inputs. For a protocol mismatch, check the model ID and its `protocols` in the [GetAPI catalog](https://getapi.pro/api/public/catalog). A request to `/v1/v1/messages` means the Anthropic base URL has an extra `/v1`.
