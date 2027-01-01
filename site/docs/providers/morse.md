---
title: Morse
sidebar_label: Morse
description: Compare open-weight models on Morse in Promptfoo. Use the OpenAI-compatible endpoint and a shared configuration to request a privacy floor for both models.
sidebar_position: 42
---

# Morse

Use the [OpenAI provider](/docs/providers/openai/) to compare models on [Morse](https://trymorse.ai/inference). The [inference API](https://trymorse.ai/inference/docs/privacy-tiers) supports Anonymous, Private and TEE tiers. End-to-end encryption is available only in the Morse app.

Review the [privacy policy](https://trymorse.ai/privacy-policy) before sending data. The example requests at least the Private tier. If no route satisfies the floor, the API can return `400 privacy_floor_unmet`. This setting governs routing at Morse. It does not change how Promptfoo stores results locally.

## Setup

Create a key in the [Morse console](https://console.trymorse.ai) and set `MORSE_API_KEY`. Choose model IDs from the [catalog](https://trymorse.ai/inference/models) or `GET https://inference.trymorse.ai/v1/models`.

## Comparing models

```yaml title="promptfooconfig.yaml"
prompts:
  - 'What is the capital of France? Answer with just the city name.'

providers:
  - id: openai:chat:z-ai/glm-5.3-flash
    config: &morse
      apiBaseUrl: https://inference.trymorse.ai/v1
      apiKeyEnvar: MORSE_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_tokens: 4096
      showThinking: false
      passthrough:
        provider:
          min_privacy: private
  - id: openai:chat:deepseek/deepseek-v4.1-flash
    config: *morse

tests:
  - assert:
      - type: equals
        value: Paris
```

Run `npx promptfoo@latest eval`. Both models share the same privacy floor, dedicated key and empty organization header. The assertion checks the answer without separate reasoning fields.
