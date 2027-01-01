---
title: SparkRay
description: Run multimodal image, video, and audio generation tasks through SparkRay's Unified Async Task API with pre-flight USD spend guards and settled cost reporting.
sidebar_position: 64
---

# SparkRay

`sparkray:<model>` runs asynchronous multimodal tasks through [SparkRay's Unified Task API](https://sparkray.ai/docs) (`POST /api/v1/jobs/quote`, `POST /v1/tasks`, and `GET /v1/tasks/{taskId}`). Billing is direct pay-as-you-go in USD, and each completed evaluation reports the settled USD cost in `response.cost`.

## Setup

1. Create an API key at [SparkRay](https://sparkray.ai) with the `run_models` and `read_tasks` capabilities.
2. Export your key:

```sh
export SPARKRAY_API_KEY=your_api_key_here
```

## Provider Format

```text
sparkray:<model>
```

Pass the exact SparkRay model ID from `GET /v1/models` or the [SparkRay model catalog](https://sparkray.ai/models):

- `sparkray:alibaba/z-image-turbo/text-to-image` — text-to-image generation
- `sparkray:alibaba/wan-3.0/image-to-video` — image-to-video generation
- `sparkray:alibaba/wan-3.0/text-to-video` — text-to-video generation
- `sparkray:alibaba/qwen-3-tts/text-to-speech` — text-to-speech synthesis

See the [multimodal task example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-sparkray) for a complete runnable configuration.

## Example

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{scene}}'

providers:
  - id: sparkray:alibaba/z-image-turbo/text-to-image
    config:
      maxCostUsd: 0.05
      input:
        aspect_ratio: '16:9'

tests:
  - vars:
      scene: A sunlit architectural studio with warm timber beams and matte concrete walls
    assert:
      - type: javascript
        value: typeof output === 'string' && output.startsWith('https://')
```

For image-to-video or other models with additional inputs, pass them under `config.input`:

```yaml
providers:
  - id: sparkray:alibaba/wan-3.0/image-to-video
    config:
      maxCostUsd: 0.5
      input:
        image_url: https://example.com/keyframe.png
        duration: 5
        resolution: 720p
```

## Pre-Flight Quoting and Spend Guard

By default (`quoteFirst: true`), Promptfoo quotes each task via `POST /api/v1/jobs/quote` before creating it:

- If `maxCostUsd` is set and the quoted worst-case USD amount (`max(amountUsd, maxAmountUsd)`) exceeds `maxCostUsd`, the call fails closed without creating a task.
- When the quote passes, Promptfoo sends the quoted `amountUsd` as `expectedCost` on `POST /v1/tasks` together with a unique `Idempotency-Key` header. If pricing increases before reservation, SparkRay rejects the request with HTTP 409 without creating a task.
- Once the task reaches `succeeded`, Promptfoo returns the extracted output URLs or text in `response.output`, the raw task payload in `response.raw`, the settled USD charge in `response.cost`, and `{ taskId, model, state, settled, files }` in `response.metadata`.

## Configuration

| Parameter        | Type             | Default                   | Description                                                                                         |
| ---------------- | ---------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| `input`          | object           | `{}`                      | Extra model-specific parameters merged into the task `input` object alongside the rendered prompt.  |
| `promptField`    | string           | `'prompt'`                | Field name in `input` that receives the rendered prompt (for example `'text'` for TTS models).      |
| `quoteFirst`     | boolean          | `true`                    | Request a free price quote before task creation and forward `expectedCost` to `POST /v1/tasks`.     |
| `maxCostUsd`     | string \| number | —                         | Maximum worst-case USD spend allowed per task. Fails closed before task creation if exceeded.       |
| `pollIntervalMs` | integer          | `2000`                    | Polling interval in milliseconds for `GET /v1/tasks/{taskId}` (`1`–`60000`).                        |
| `timeoutMs`      | integer          | `REQUEST_TIMEOUT_MS`      | Overall wait timeout in milliseconds for task completion (defaults to `300000`).                    |
| `apiBaseUrl`     | string           | `https://api.sparkray.ai` | Override the SparkRay API origin (also configurable via `SPARKRAY_API_BASE_URL`).                   |
| `apiKey`         | string           | —                         | API key override (prefer `SPARKRAY_API_KEY` or `apiKeyEnvar`).                                      |
| `apiKeyEnvar`    | string           | `SPARKRAY_API_KEY`        | Environment variable name used to resolve the API key.                                              |
| `webhookUrl`     | string           | —                         | Optional public HTTPS webhook URL forwarded on task creation (bypasses response caching).           |
| `cacheNamespace` | string           | —                         | Optional non-secret account or workspace label to enable and partition persistent response caching. |

## Caching

Because SparkRay task outputs include account-scoped task IDs, settled costs, and signed download URLs, persistent response caching is disabled by default unless you set a non-secret `cacheNamespace` (for example `team-prod`). Even with `cacheNamespace` set, requests that reference account-scoped SparkRay assets (`sparkray://...`), inline `data:` URIs, signed or query-parameterized URLs, credential-bearing URL or `apiBaseUrl` paths, sensitive input keys, or `webhookUrl` bypass the cache. Cached signed output URLs whose `expiresAt` timestamp has passed are automatically refreshed.

## Chat Models (OpenAI-Compatible)

SparkRay also serves chat models (such as `anthropic/claude-sonnet-5.5/chat` and `deepseek/v4.1-flash/chat`) over an OpenAI-compatible Chat Completions endpoint. Use Promptfoo's built-in `openai:chat:<model>` provider with `apiBaseUrl` instead of `sparkray:`:

```yaml
providers:
  - id: openai:chat:anthropic/claude-sonnet-5.5/chat
    config:
      apiBaseUrl: https://api.sparkray.ai/v1
      apiKeyEnvar: SPARKRAY_API_KEY
```

## Environment Variables

| Variable                | Description                                               |
| ----------------------- | --------------------------------------------------------- |
| `SPARKRAY_API_KEY`      | SparkRay API key (required unless `apiKey` is set).       |
| `SPARKRAY_API_BASE_URL` | Optional API origin override (`https://api.sparkray.ai`). |
