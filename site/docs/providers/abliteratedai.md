---
title: AbliteratedAI Provider
sidebar_label: AbliteratedAI
description: 'Evaluate six AbliteratedAI models with Promptfoo, including DeepSeek and GLM reasoning controls, streaming, tool calling, and multimodal prompts.'
sidebar_position: 84
---

# AbliteratedAI

The `abliteratedai:` provider connects Promptfoo to
[AbliteratedAI's](https://abliteratedai.io/) OpenAI-compatible Chat Completions API.

:::warning Safety

These models are modified to reduce refusals. Review outputs before using
them in applications, and follow the applicable model licenses.

:::

## Setup

1. Create a personal API key in [AbliteratedAI](https://abliteratedai.io/).
2. Set it in your shell:

   ```sh
   export ABLITERATEDAI_API_KEY=your-key-here
   ```

The shared daily trial and personal API keys have different limits; see the
[pricing page](https://abliteratedai.io/pricing) for current details.

## Environment Variables

| Variable                     | Description                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `ABLITERATEDAI_API_KEY`      | API key sent as the bearer token. Required unless `apiKey` is set in the provider config.  |
| `ABLITERATEDAI_API_BASE_URL` | Override for the Chat Completions base URL. Defaults to `https://api.abliteratedai.io/v1`. |

Provider config values take precedence over environment variables. Use
`apiKeyEnvar` to read the key from a different environment variable.

## Models

Use the exact public model ID from
[AbliteratedAI's model list](https://abliteratedai.io/models). These IDs are
current at the time of writing:

| Model ID                          | Family              |
| --------------------------------- | ------------------- |
| `deepseek-v4.1-flash-abliterated` | DeepSeek V4.1 Flash |
| `glm-5.3-abliterated`             | GLM 5.3             |
| `glm-5.3-flash-abliterated`       | GLM 5.3 Flash       |
| `glm-5.4-abliterated`             | GLM 5.4             |
| `kimi-k3.1-pro-abliterated`       | Kimi K3.1 Pro       |
| `Qwen4-35b-abliterated`           | Qwen4 35B           |

The provider passes the model ID through unchanged. Model IDs are
case-sensitive; in particular, `Qwen4-35b-abliterated` starts with a capital
`Q`.

## Basic Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{question}}'

providers:
  - id: abliteratedai:deepseek-v4.1-flash-abliterated
    config:
      reasoning_effort: none
      max_tokens: 1024

tests:
  - vars:
      question: 'What is 17 times 6? Reply with only the number.'
    assert:
      - type: icontains
        value: '102'
```

Run the eval:

```sh
npx promptfoo@latest eval --no-cache
```

`abliteratedai:<model>` is the default syntax;
`abliteratedai:chat:<model>` is also supported.

## Reasoning

When you set `reasoning_effort` in the provider config or in a prompt config,
the provider forwards it as a top-level field on Chat Completions, including
for model names that Promptfoo does not recognize as OpenAI models.
Supported values depend on the model:

- **DeepSeek V4.1 Flash Abliterated:** `reasoning_effort: none` turns thinking
  off. Omit it to use the model's default thinking behavior.
- **GLM 5.4 Abliterated:** reasoning is always on. Use `low`, `high`, or `max`.
- **Other models:** expose their native reasoning behavior. Do not assume the
  DeepSeek or GLM controls apply to every family.

See the [reasoning guide](https://abliteratedai.io/docs) for the current
model-specific controls. `max_tokens` remains available for reasoning
workloads.

Promptfoo grades the final answer by default. Set `showThinking: true` to
include a returned reasoning trace in the output sent to assertions.

To bypass the provider option and control the raw request body yourself, use
`passthrough`:

```yaml
config:
  reasoning_effort: max
  passthrough:
    reasoning_effort: none
```

An explicit `passthrough.reasoning_effort` takes precedence, including when
its value is `null`.

## OpenAI Compatibility

Chat Completions supports streaming, tool calling, structured output, and
image inputs on models whose [model card](https://abliteratedai.io/models)
lists them. Sampling parameters use the same configuration as the
[OpenAI provider](/docs/providers/openai/). For Anthropic Messages or
Responses endpoints, see the
[API documentation](https://abliteratedai.io/docs) for supported fields and
feature boundaries.

### Image Input

```yaml title="promptfooconfig.yaml"
prompts:
  - file://prompt.json

providers:
  - id: abliteratedai:glm-5.4-abliterated
    config:
      reasoning_effort: low
      max_tokens: 512

tests:
  - vars:
      question: 'What is in this image?'
    assert:
      - type: icontains
        value: stonehenge
```

```json title="prompt.json"
[
  {
    "role": "user",
    "content": [
      { "type": "text", "text": "{{question}}" },
      {
        "type": "image_url",
        "image_url": {
          "url": "https://upload.wikimedia.org/wikipedia/commons/thumb/3/3c/Stonehenge2007_07_30.jpg/1280px-Stonehenge2007_07_30.jpg"
        }
      }
    ]
  }
]
```
