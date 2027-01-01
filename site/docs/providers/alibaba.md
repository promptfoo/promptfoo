---
title: Alibaba Cloud (Qwen) Provider
sidebar_label: Alibaba Cloud (Qwen)
description: Configure Alibaba Cloud's DashScope API for Qwen chat, reasoning, vision, and embedding models in Promptfoo.
keywords: [alibaba, qwen, qwen3, dashscope, deepseek, qwq, reasoning, vision, multimodal, llm]
---

# Alibaba Cloud (Qwen)

[Alibaba Cloud's DashScope API](https://www.alibabacloud.com/help/en/model-studio/getting-started/models) provides OpenAI-compatible access to Qwen language models. Use [OpenAI provider options](/docs/providers/openai/) supported by your chosen model.

## Setup

To use Alibaba Cloud's API, set the `DASHSCOPE_API_KEY` environment variable or specify via `apiKey` in the configuration file:

```sh
export DASHSCOPE_API_KEY=your_api_key_here
```

## Configuration

```yaml
providers:
  - id: alibaba:qwen4-max
    config:
      omitDefaults: true
      showThinking: false
```

:::note

Use `alibaba:`, `alicloud:`, `aliyun:`, or `dashscope:` as the prefix.

The default endpoint is `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` (Singapore). If your key was issued elsewhere, set `apiBaseUrl` to your [regional workspace endpoint](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope), including `/compatible-mode/v1`.

:::

## Supported Models

<a id="qwen-25-series" />
<a id="qwen-2-series" />
<a id="qwen-15-series" />
<a id="qwen-3-open-source-models" />

Choose a Chat Completions or text embedding model from [your region’s catalog](https://www.alibabacloud.com/help/en/model-studio/models). Promptfoo forwards the ID to DashScope, including dated releases and third-party models.

### Qwen 4

<a id="reasoning--research" />
<a id="coding--math" />

Use `alibaba:qwen4-max` or `alibaba:qwen4-35b-a3b` for chat. Both support a 1M-token context and tool calling. Promptfoo skips the default 1,024-token cap for Qwen 4 so it doesn’t cut off the answer during reasoning. In the example above, `omitDefaults` also skips the default temperature of zero. `showThinking: false` grades only the final answer.

### Qwen 3 Flagship

<a id="vision--multimodal" />

For chat, try `qwen3.7-plus` or the lower-cost `qwen3.8-flash`. For images and video, try `qwen3.8-max`.

### Qwen 3 Omni & Realtime

<a id="audio--speech" />

`alibaba:qwen3.8-omni-flash` accepts text, images, audio, and video and returns text. [Realtime](https://www.alibabacloud.com/help/en/model-studio/omni) and [streaming speech recognition](https://www.alibabacloud.com/help/en/model-studio/qwen-asr-realtime-interaction-process) use separate APIs.

### Third-party Models

Use the DashScope ID, which can differ from the model vendor’s ID. Examples include `alibaba:deepseek-v4.1-flash`, `alibaba:kimi-k3`, and `alibaba:ZHIPU/GLM-5.3`.

### Embeddings

Use `alibaba:embedding:<model>` for text embeddings, such as `text-embedding-v4` or `qwen3.7-text-embedding`. Omitting `embedding:` sends a chat request.

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: alibaba:embedding:text-embedding-v4
```

### Image Generation

The `alibaba` provider does not call image-generation endpoints. To use models such as `qwen-image-3.0`, configure the [HTTP provider](/docs/providers/http/) for [Alibaba's image API](https://www.alibabacloud.com/help/en/model-studio/qwen-image-api).

## Additional Configuration

For Qwen 4, `deepseek-v4.1-flash`, `deepseek-v4-pro`, `deepseek-v4-pro-0813`, `deepseek-v4-flash-0731`, `glm-5.3`, and `glm-5.2`, Promptfoo forwards `reasoning_effort` and sends an explicit `max_tokens` or `max_completion_tokens` as `max_completion_tokens` to cap reasoning and the answer together. With `glm-5.2` and `passthrough.thinking_budget`, `max_tokens` limits only the answer.

A prompt limit overrides the provider limit. Within each configuration, `passthrough` takes precedence. Set the limit to `null` to clear it, including a limit from `OPENAI_MAX_COMPLETION_TOKENS`. Check [DashScope’s Chat Completions reference](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions) for the settings each model supports.

Put DashScope-specific request fields under `config.passthrough`. For example, `enable_thinking` controls thinking mode on Qwen3.8 and Qwen3.7 chat models:

```yaml
providers:
  - id: alibaba:qwen3.8-max
    config:
      passthrough:
        enable_thinking: true
```

## See Also

- [OpenAI Provider](/docs/providers/openai)

## Reference

- [Alibaba Cloud DashScope documentation](https://www.alibabacloud.com/help/en/model-studio/getting-started/models)
