---
title: Synap402
sidebar_label: Synap402
sidebar_position: 64
description: Configure Synap402 chat models in Promptfoo with the OpenAI-compatible provider, covering base URL, API key scoping, reasoning output, and rubric grading.
---

# Synap402

[Synap402](https://synap402.com) serves open-weight models through an [OpenAI-compatible API](https://synap402.com/docs). Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with Synap402's endpoint and API key.

Synap402 documents its data handling in its [privacy policy](https://synap402.com/privacy) and [terms of service](https://synap402.com/terms).

## Setup

Create a key on your [Synap402 account page](https://synap402.com/account) — keys start with `sk-pool-` — and set `SYNAP_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:qwen3-coder-30b
    config:
      apiBaseUrl: https://synap402.com/v1
      apiKeyEnvar: SYNAP_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_tokens: 512
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `SYNAP_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- Set `max_tokens` to cap output. Promptfoo's default is 1024 unless you set `OPENAI_MAX_TOKENS` or `omitDefaults: true`.
- Some models, such as `gpt-oss-20b`, return reasoning in a separate field. Promptfoo prepends it to the answer as `Thinking: …`; set `showThinking: false` to keep it out of assertions.
- For [similarity assertions](/docs/configuration/expected-outputs/similar/), configure an embedding model separately. See the [Synap402 catalog](https://synap402.com/models) for available models. `llm-rubric` and other model-graded assertions work against Synap402 by setting `defaultTest.options.provider`.

Check [pricing](https://synap402.com/pricing) for current rates.

## Free tier

Synap402 offers a [free tier](https://synap402.com/free) for `qwen3-coder-30b` with daily token and request limits. The full example also uses a paid model for answers and grading. Check your account balance before running it.

## Example

The [provider-synap402 example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-synap402) compares two chat models and grades a rubric assertion with Synap402 using the same API key.
