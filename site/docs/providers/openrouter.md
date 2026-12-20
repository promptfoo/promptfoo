---
sidebar_label: OpenRouter
description: 'Find new models in the OpenRouter catalog, choose the right API endpoint, and configure reasoning, routing, and cost reporting for promptfoo evals.'
---

# OpenRouter

[OpenRouter](https://openrouter.ai/) provides a unified interface for accessing LLM APIs, including models from OpenAI, Meta, Perplexity, and others. It follows the OpenAI API format - see our [OpenAI provider documentation](/docs/providers/openai/) for base API details.

## Setup

1. Get your API key from [OpenRouter](https://openrouter.ai/)
2. Set the `OPENROUTER_API_KEY` environment variable or specify `apiKey` in your config

## Popular current models

Choose a model from [OpenRouter's catalog](https://openrouter.ai/models?order=newest). If it lists `/api/v1/chat/completions`, prefix the exact ID with `openrouter:`. New IDs, aliases starting with `~`, and variants such as `:free` work without a Promptfoo update. Prefer a versioned ID for repeatable comparisons.

To list the newest text-output Chat Completions IDs, run this command with [jq](https://jqlang.org/):

```sh
curl -fsSL 'https://openrouter.ai/api/v1/models?output_modalities=all' |
  jq -r '[.data[] | select(.endpoints | index("/api/v1/chat/completions"))
                  | select(.architecture.output_modalities == ["text"])]
         | sort_by(-.created) | .[:20][] | "openrouter:" + .id'
```

The catalog's `created` date reflects when OpenRouter listed the ID. Check `supported_parameters` and the model page for required inputs, such as `tools` for a tool-only model. Batch-only IDs ending in `:batch` require a separate asynchronous API.

## Basic Configuration

This eval compares two models on the same prompt. `omitDefaults: true` avoids injecting an unsupported temperature or a token limit that could truncate reasoning. `showThinking: false` keeps reasoning text out of the graded answer.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: openrouter:google/gemini-helium
    config:
      omitDefaults: true
      showThinking: false
  - id: openrouter:mistralai/mistral-5-flash
    config:
      omitDefaults: true
      showThinking: false

prompts:
  - 'Which planet is closest to the Sun? Reply with only its name.'

tests:
  - assert:
      - type: icontains
        value: Mercury
```

For Responses, use `openai:responses:openai/gpt-6.3-astra` with `apiBaseUrl: https://openrouter.ai/api/v1` and `apiKeyEnvar: OPENROUTER_API_KEY` in its config. OpenRouter Responses is stateless. Replay the conversation for each request.

OpenRouter also offers `openai/gpt-6.2-astra-pro` and `openai/gpt-6.2-sol-pro`. These gateway model IDs select pro reasoning mode. See [OpenRouter's OpenAI catalog](https://openrouter.ai/openai/).

If you route OpenRouter traffic through a proxy or OpenRouter-compatible gateway, set `apiBaseUrl` in the provider config. Precedence is `config.apiBaseUrl` → the hardcoded OpenRouter default (`https://openrouter.ai/api/v1`); the generic OpenAI `OPENAI_API_BASE_URL` / `OPENAI_BASE_URL` env fallbacks are not consulted for this provider.

The same pattern applies to `apiKeyEnvar` — set it to read your API key from a custom environment variable name (default `OPENROUTER_API_KEY`).

```yaml
providers:
  - id: openrouter:openai/gpt-6-luna
    config:
      apiBaseUrl: https://proxy.example.com/openrouter/api/v1
      apiKeyEnvar: MY_PROXY_KEY # optional: read the Bearer token from $MY_PROXY_KEY
```

## Cost reporting

By default, promptfoo uses the [reported `usage.cost`](https://openrouter.ai/docs/cookbook/administration/usage-accounting) as the charge to your OpenRouter account. This also applies to the generic OpenAI Chat, Responses, and transcription providers at `https://openrouter.ai/api/v1`, `https://eu.openrouter.ai/api/v1`, and `https://us.openrouter.ai/api/v1`. Check the regional host's `/api/v1/models` endpoint for model availability. [OpenRouter in-region routing](https://openrouter.ai/blog/announcements/us-in-region-routing/)

Missing or invalid charges remain unknown. Reported upstream amounts remain separate metadata fields.

For responses explicitly marked `usage.is_byok: true`, generic `cost` is unavailable unless you configure complete, valid token rates. With [Bring Your Own Key (BYOK)](https://openrouter.ai/docs/guides/overview/auth/byok), your upstream provider bills inference separately, so a zero or fee-only OpenRouter charge does not establish the combined cost. Responses with a missing or invalid BYOK flag continue to use the reported account charge; their route remains unknown in metadata.

To supply your own per-token estimate, configure `cost`, or both `inputCost` and `outputCost`. Valid configured rates take priority over reported billing, including for BYOK. Both prompt and completion token counts are required. Incomplete or invalid rates or counts leave cost unknown. This estimate is based on your configured rates, not a reconciled invoice.

Successful responses expose validated billing facts under `metadata.openrouter`:

| Field                                                          | Meaning                                                        |
| -------------------------------------------------------------- | -------------------------------------------------------------- |
| `accountCharge`                                                | Reported charge to your OpenRouter account, including zero.    |
| `isByok`                                                       | Reported boolean route flag; omitted when missing or invalid.  |
| `reportedUpstreamInferenceCost`                                | OpenRouter-reported upstream inference amount, when available. |
| `reportedUpstreamPromptCost`, `reportedUpstreamCompletionCost` | Independently reported prompt and completion components.       |
| `reportedServerToolCost`                                       | Reported server tool component, when available.                |

Missing or invalid amounts are omitted. These fields appear in response details and JSON exports, independently of any configured estimate. Cost assertions require a known cost; their existing error handling can omit response metadata from the exported error row. General cost totals sum only known costs and can therefore be incomplete when some responses have unavailable cost.

Cache replays retain logical cost and billing metadata. The evaluator records zero additional incurred cost for cached responses with a known cost.

## Provider errors

OpenRouter can report a [provider error alongside partial output](https://openrouter.ai/docs/api/reference/errors-and-debugging). If OpenRouter explicitly marks the error as a refusal or a content-policy block, promptfoo preserves available output from Chat or Responses and records the refusal for the [`is-refusal` assertion](/docs/configuration/expected-outputs/deterministic/#is-refusal). Provider access errors and other generation errors remain evaluation errors; Chat also retains any partial output in the raw response.

## Features

The `openrouter:` provider uses Chat Completions, even when the catalog lists other endpoints for the same model. For image or music generation, use a provider that handles the model's output format, such as [Google AI Studio](./google.md) for Nano Banana 3 and Lyria 4.

You can also set `apiBaseUrl: https://openrouter.ai/api/v1` and `apiKeyEnvar: OPENROUTER_API_KEY` on these OpenAI-compatible providers.

- For text embeddings, use `openai:embedding:<OpenRouter ID>` with a model that lists `/api/v1/embeddings`.
- For speech synthesis, use `openai:tts:<OpenRouter ID>` with a `voice` and binary `response_format` from the [speech catalog](https://openrouter.ai/api/v1/audio/speech/models). The provider limits input to 4,096 characters.

### Transcribe a recording

Use `openai:transcription:<OpenRouter ID>` with OpenRouter's base URL and key. The prompt is the path to a recording you can share with the provider. [OpenRouter accepts multipart uploads](https://openrouter.ai/docs/guides/overview/multimodal/stt) up to 25 MB.

```yaml
providers:
  - id: openai:transcription:microsoft/mai-transcribe-2.5
    config:
      apiBaseUrl: https://openrouter.ai/api/v1
      apiKeyEnvar: OPENROUTER_API_KEY
prompts:
  - ./recording.wav
```

Promptfoo requests JSON by default. To get timestamps, choose a model that supports `verbose_json` in the [transcription catalog](https://openrouter.ai/api/v1/audio/transcriptions/models) and set `timestamp_granularities: [word]`.

## Structured content parts

Some models return OpenAI-style structured content instead of a plain string — that is,
`message.content` is an array of `{ type: 'text', ... }` and `{ type: 'image_url', ... }` parts.
When there is no plain-string content to use, promptfoo preserves that array as the output value
rather than stringifying it.

Because the output is an array rather than a string, string assertions such as `contains` will not
match it directly. Use a `transform` to pull out the parts you want to assert on:

```yaml title="promptfooconfig.yaml"
tests:
  - vars:
      question: Describe this chart
    assert:
      - type: contains
        value: revenue
        transform: |
          Array.isArray(output)
            ? output.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
            : output
```

## Thinking/Reasoning Models

For models that accept `reasoning_effort`, set it in the provider config. For models that support OpenRouter's nested [reasoning options](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), set `passthrough.reasoning.effort` or `passthrough.reasoning.max_tokens`. Choose either an effort or a token budget.

For multi-turn GPT-6 Chat requests, OpenRouter supports changing effort through a [`configuration_update` on an empty system or developer message](https://openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/gpt-6#chat-completions-api). This is an OpenRouter extension; native OpenAI Chat Completions does not support it.

Some models like Gemini 2.5 Pro include thinking tokens in their responses. You can control whether these are shown using the `showThinking` parameter:

```yaml
providers:
  - id: openrouter:google/gemini-2.5-pro
    config:
      showThinking: false # Hide thinking content from output (default: true)
```

When `showThinking` is true (default), the output includes thinking content:

```
Thinking: <reasoning process>

<actual response>
```
