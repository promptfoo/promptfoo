---
sidebar_label: OpenRouter
description: "Access 300+ models through OpenRouter's unified API gateway with configurable routing, proxy support, and OpenAI-compatible requests"
---

# OpenRouter

[OpenRouter](https://openrouter.ai/) provides a unified interface for accessing LLM APIs, including models from OpenAI, Meta, Perplexity, and others. It follows the OpenAI API format - see our [OpenAI provider documentation](/docs/providers/openai/) for base API details.

## Setup

1. Get your API key from [OpenRouter](https://openrouter.ai/)
2. Set the `OPENROUTER_API_KEY` environment variable or specify `apiKey` in your config

## Popular current models

OpenRouter's catalog changes quickly. These are popular model IDs that work well as starting points. Context lengths are from the OpenRouter catalog — check [OpenRouter Models](https://openrouter.ai/models) (or `GET /api/v1/models`) for live values.

| Model ID                                                                                                   | Context (tokens) | Good for                           |
| ---------------------------------------------------------------------------------------------------------- | ---------------: | ---------------------------------- |
| [openai/gpt-6.2-astra](https://openrouter.ai/openai/gpt-6.2-astra)                                         |        1,050,000 | Complex reasoning and coding       |
| [openai/gpt-6.2-sol](https://openrouter.ai/openai/gpt-6.2-sol)                                             |        1,050,000 | Multistep agent workflows          |
| [anthropic/claude-opus-5.5](https://openrouter.ai/anthropic/claude-opus-5.5)                               |        1,000,000 | Long-running agentic workflows     |
| [openai/gpt-6-luna](https://openrouter.ai/openai/gpt-6-luna)                                               |        1,050,000 | Fast, lower-cost OpenAI evals      |
| [anthropic/claude-haiku-4.5](https://openrouter.ai/anthropic/claude-haiku-4.5)                             |          200,000 | Lower-latency Claude runs          |
| [google/gemini-2.5-pro](https://openrouter.ai/google/gemini-2.5-pro)                                       |        1,048,576 | Reasoning-heavy tasks              |
| [google/gemini-2.5-flash](https://openrouter.ai/google/gemini-2.5-flash)                                   |        1,048,576 | Fast multimodal and general chat   |
| [meta-llama/llama-4-maverick](https://openrouter.ai/meta-llama/llama-4-maverick)                           |        1,048,576 | Popular open-weight frontier model |
| [deepseek/deepseek-v3.2](https://openrouter.ai/deepseek/deepseek-v3.2)                                     |          163,840 | Cost-efficient reasoning and tools |
| [mistralai/mistral-small-3.2-24b-instruct](https://openrouter.ai/mistralai/mistral-small-3.2-24b-instruct) |          131,072 | Compact Mistral general use        |
| [qwen/qwen3-32b](https://openrouter.ai/qwen/qwen3-32b)                                                     |          131,072 | Strong open multilingual model     |

For the full catalog of 300+ models and pricing, visit [OpenRouter Models](https://openrouter.ai/models).

## Basic Configuration

The `openrouter:<model>` provider uses Chat Completions.

For Responses, use `openai:responses:openai/gpt-6.2-sol` with `apiBaseUrl: https://openrouter.ai/api/v1` and `apiKeyEnvar: OPENROUTER_API_KEY` in its config. OpenRouter Responses is stateless. Replay the conversation for each request.

OpenRouter also offers `openai/gpt-6.2-astra-pro` and `openai/gpt-6.2-sol-pro`. These gateway model IDs select pro reasoning mode. [OpenRouter's OpenAI catalog](https://openrouter.ai/openai/)

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: openrouter:openai/gpt-6.2-sol
    config:
      reasoning_effort: medium
      max_completion_tokens: 1000

  - id: openrouter:anthropic/claude-opus-5
    config:
      omitDefaults: true
      max_tokens: 2000

  - id: openrouter:google/gemini-2.5-flash
    config:
      temperature: 0.7
      max_tokens: 4000
```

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

By default, promptfoo uses the [reported `usage.cost`](https://openrouter.ai/docs/cookbook/administration/usage-accounting) as the charge to your OpenRouter account. This also applies to the generic OpenAI Chat and Responses providers at `https://openrouter.ai/api/v1`, `https://eu.openrouter.ai/api/v1`, and `https://us.openrouter.ai/api/v1`. Check the regional host's `/api/v1/models` endpoint for model availability. [OpenRouter in-region routing](https://openrouter.ai/blog/announcements/us-in-region-routing/)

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

- Access to 300+ models through a single API
- Mix free and paid models in your evaluations
- Support for text and multimodal (vision) models
- Compatible with OpenAI API format
- Pay-as-you-go pricing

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

For GPT-6 Sol and Luna, set `reasoning_effort` or `passthrough.reasoning`. Choose either a named effort or a token budget (`passthrough.reasoning.max_tokens`).

For multi-turn Chat requests, OpenRouter supports changing effort through a [`configuration_update` on an empty system or developer message](https://openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/gpt-6#chat-completions-api). This is an OpenRouter extension; native OpenAI Chat Completions does not support it.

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

## Decisions

Use `openrouter:decisions:<model>` with a model from the [Decisions catalog](https://openrouter.ai/api/v1/models?output_modalities=decisions). This route posts to `/api/v1/decisions` with `OPENROUTER_API_KEY`. It sends the rendered prompt as `state` and returns an object with one answer per question ID.

```yaml title="promptfooconfig.yaml"
providers:
  - id: openrouter:decisions:typesafe/jev-1.16
    config:
      questions:
        queue:
          type: choice
          instructions: Which team should handle this ticket?
          criteria:
            billing: Charges and refunds
            support: Technical issues

prompts:
  - I was charged twice for the same order.

tests:
  - assert:
      - type: javascript
        value: output.queue.type === 'choice' && output.queue.choice === 'billing'
```

Each model supports a subset of [OpenRouter's question types](https://openrouter.ai/docs/guides/features/decisions), including `noul` (yes probability), `choice`, `score`, and extraction. A model can refuse a single question while answering the others. Check the answer's `type` before using its value. Promptfoo reports an error for missing, mismatched or truncated answers.

To send structured input, set `config.state` to an object or array. For example, `state: { ticket: '{{prompt}}', product: '{{product}}' }` combines the prompt and a test variable. You can also set `assets`, `reference_date`, `provider`, `session_id`, `trace`, and `user` in the provider config. This route skips the response cache and follows the same [cost reporting](#cost-reporting) rules as OpenRouter chat.

### Grade text with Decisions

Set the provider on an assertion to grade another model's output. Promptfoo builds the question and uses the text under test as the state.

```yaml title="promptfooconfig.yaml"
providers:
  - echo
prompts:
  - We will refund the duplicate charge.
tests:
  - assert:
      - type: llm-rubric
        value: The reply offers a refund.
        provider: openrouter:decisions:typesafe/jev-1.16
      - type: classifier
        value: refund
        threshold: 0.8
        provider:
          id: openrouter:decisions:typesafe/jev-1.16
          config:
            instructions: What remedy does the reply offer?
            labels: [refund, replacement, other]
```

- `llm-rubric` uses the yes probability. Put the criterion in the assertion’s `value`. This provider ignores `rubricPrompt`. For an ordered scale, supply at least two descriptions in `config.levels`, lowest first. Promptfoo divides the returned score by the highest level index. The provider's `config.threshold` defaults to `0.5`.
- `classifier` accepts a list of labels or a map of labels to descriptions. The assertion's `threshold` applies to the probability of the requested label. A model that returns only a winning label cannot grade this assertion.

A refusal produces a grading error. Direct `config.questions`, `config.state` and `config.assets` do not override the output under test or the grading question.
