---
sidebar_label: OpenRouter
description: 'Find new models in the OpenRouter catalog, choose the right API endpoint, and configure reasoning, routing, and cost reporting for promptfoo evals.'
---

# OpenRouter

[OpenRouter](https://openrouter.ai/) receives the prompt and routes it to an upstream model provider. Review the selected route, provider fallback policy, retention, and pricing before sending private data. The adapter uses the OpenAI-compatible Chat Completions request shape.

## Setup

1. Get your API key from [OpenRouter](https://openrouter.ai/)
2. Set the `OPENROUTER_API_KEY` environment variable or specify `apiKey` in your config

## Popular current models

Prefix any Chat Completions ID in [OpenRouter’s catalog](https://openrouter.ai/models?order=newest) with `openrouter:`. Keep aliases (`~`) and suffixes (`:free`) intact. For repeatable comparisons, use a versioned ID.

Check the catalog’s `expiration_date` and the [provider endpoints for the exact ID](https://openrouter.ai/api/v1/models/google/gemini-helium/endpoints). An empty endpoint list means no public route was advertised. Dates can differ by variant and from the original developer’s API.

Use [jq](https://jqlang.org/) to list the 20 newest text-output chat IDs with no announced expiration.

```sh
curl -fsSL 'https://openrouter.ai/api/v1/models?output_modalities=all' |
  jq -r '[.data[] | select(.endpoints | index("/api/v1/chat/completions"))
                  | select(.architecture.output_modalities == ["text"] and .expiration_date == null)]
         | sort_by(-.created) | .[:20][] | "openrouter:" + .id'
```

Listing dates can differ from release dates. Check `supported_parameters` and required inputs such as `tools`. Batch-only IDs (`:batch`) require an asynchronous API.

## Basic Configuration

Compare two models on one prompt. `omitDefaults` skips default sampling and token limits. `showThinking: false` grades only the answer.

```yaml title="promptfooconfig.yaml"
prompts:
  - Reply with a short greeting.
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

[OpenRouter’s GPT models](https://openrouter.ai/openai/) include IDs such as `openai/gpt-6.2-sol-pro` that select pro reasoning mode.

For a proxy, override `apiBaseUrl` and, if needed, `apiKeyEnvar`. The `openrouter:` provider ignores `OPENAI_API_BASE_URL` and `OPENAI_BASE_URL`.

```yaml
providers:
  - id: openrouter:openai/gpt-6-luna
    config:
      apiBaseUrl: https://openrouter-gateway.example.invalid/api/v1
      apiKeyEnvar: MY_PROXY_KEY # dedicated credential for the verified gateway
```

### Routing Claude requests

Use the exact ID from [OpenRouter's catalog](https://openrouter.ai/models), including any routing suffix. For example, this request can fall back from Sonnet to Opus.

```yaml
providers:
  - id: openrouter:anthropic/claude-sonnet-5.6
    config:
      models:
        - anthropic/claude-sonnet-5.6
        - anthropic/claude-opus-5.6
      max_tokens: 4096
      passthrough:
        reasoning: { effort: low }
```

The request shares settings across the fallback list. Promptfoo omits `temperature`, `top_p` and `top_k` if any named Claude model rejects them. It warns and omits a forced tool choice only when every named model rejects it. Use `auto` or `none` if a mixed route includes such a model.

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

The `openrouter:<model>` shorthand uses Chat Completions. For other OpenAI-compatible endpoints, set `apiBaseUrl: https://openrouter.ai/api/v1` and `apiKeyEnvar: OPENROUTER_API_KEY`.

| Task             | Provider ID                             | Requirements                                                                                                              |
| ---------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Responses        | `openai:responses:openai/gpt-6.3-astra` | Replay the conversation on each request.                                                                                  |
| Text embeddings  | `openai:embedding:<ID>`                 | Choose a model that lists `/api/v1/embeddings`.                                                                           |
| Speech synthesis | `openai:tts:<ID>`                       | Choose a supported [voice and binary format](https://openrouter.ai/api/v1/audio/speech/models). Maximum 4,096 characters. |
| Transcription    | `openai:transcription:<ID>`             | Supply a [recording up to 25 MB](https://openrouter.ai/docs/guides/overview/multimodal/stt).                              |

For image and music outputs such as Nano Banana 3 and Lyria 4, use [Google AI Studio](./google.md).

### Transcribe a recording

The prompt supplies the path to an audio file, which Promptfoo uploads to the provider.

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

### Rerank documents

Use the [HTTP provider](./http.md) for [OpenRouter Rerank](https://openrouter.ai/docs/cookbook/evaluate-and-optimize/rag). This example checks whether the highest-scoring document has index 1. Document indices start at zero.

```yaml
providers:
  - id: https://openrouter.ai/api/v1/rerank
    label: Cohere Rerank 5 Fast via OpenRouter
    config:
      method: POST
      headers:
        Authorization: 'Bearer {{env.OPENROUTER_API_KEY}}'
        Content-Type: application/json
      body:
        model: cohere/rerank-5-fast
        query: '{{prompt}}'
        documents:
          - 'To cancel a subscription, open Settings and choose Billing.'
          - 'To recover a forgotten password, use the reset link on the sign-in page.'
        top_n: 1
      transformResponse: json.results

prompts:
  - '{{question}}'

tests:
  - vars:
      question: How do I get back into my account if I forgot my password?
    assert:
      - type: javascript
        value: |
          const ranked = typeof output === 'string' ? JSON.parse(output) : output;
          return ranked.length === 1 && ranked[0].index === 1 && Number.isFinite(ranked[0].relevance_score);
```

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

For multi-turn GPT-6 Chat requests, OpenRouter supports changing effort through a [`configuration_update` on an empty system or developer message](https://openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/gpt-6#chat-completions-api). This extension is specific to OpenRouter.

Some models return reasoning text alongside their answer. Set `showThinking: false` to hide it from formatted output, or set `config.showThinking` on a prompt to override the provider setting. The setting controls display; model reasoning and raw diagnostic responses are unchanged.

```yaml
providers:
  - id: openrouter:google/gemini-helium
    config:
      showThinking: false # Hide thinking content from output (default: true)
```

When `showThinking` is true (default), the output includes thinking content:

```
Thinking: <reasoning process>

<actual response>
```
