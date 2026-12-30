---
title: MiniMax Provider
sidebar_label: MiniMax
sidebar_position: 50
description: Use MiniMax M4, M4 Highspeed, and M3.1 Flash in Promptfoo. Configure thinking depth, output limits, and cost estimates for the global and US endpoints.
---

import Link from '@docusaurus/Link';

# MiniMax

[MiniMax](https://platform.minimax.io/) provides an OpenAI-compatible API for their language models. The MiniMax provider follows the [OpenAI provider](/docs/providers/openai/) chat configuration pattern, with the MiniMax-specific parameter differences described below.

## Setup

1. Get an API key from the [MiniMax Platform](https://platform.minimax.io/)
2. Set `MINIMAX_API_KEY` environment variable or specify `apiKey` in your config

## Configuration

Use `minimax:<model>`. To grade only the final answer, set `showThinking: false` as in the [example below](#example-usage).

### Configuration Options

- `reasoning_effort` - M4, M4 Highspeed, and M3.1 Flash accept `low`, `medium`, `high`, `xhigh`, or `max` (default). Set it to `null` on a prompt to clear an inherited effort. Thinking is always on. These models use fixed `temperature` and `top_p` settings.
- `max_completion_tokens` - Budget for reasoning and the final answer combined. A small budget can leave the answer empty. Promptfoo also accepts `max_tokens` and translates it to this field.
- `apiBaseUrl` - Defaults to `https://api.minimax.io/v1`. For M4 or M4 Highspeed on MiniMax's US hosting endpoint, use `https://api-us.minimax.io/v1` with a pay-as-you-go key.
- `tools` and `tool_choice` - Use these for tool calling. MiniMax rejects the deprecated `function_call` parameter.

Promptfoo estimates [pay-as-you-go costs](https://platform.minimax.io/docs/pricing/overview) using the model, endpoint, and reported cache reads. To override rates, set `inputCost`, `outputCost`, and `cacheReadCost` in USD per token.

## Available Models

Use `minimax:MiniMax-M4`, `minimax:MiniMax-M4-Highspeed`, or `minimax:MiniMax-M3.1-Flash` for text, image, and video inputs. See MiniMax's [model comparison](https://platform.minimax.io/docs/guides/text-models-matrix) for input and output limits.

MiniMax also hosts DeepSeek V4.1 Flash as `minimax:DeepSeek-Flash`. Promptfoo uses peak rates for this route. For a DeepSeek API key, use the [DeepSeek provider](/docs/providers/deepseek/).

### MiniMax-M3 (Default)

The shorthand `minimax:` selects `MiniMax-M3`. Promptfoo accounts for M3's higher rates above 512,000 input tokens and for `service_tier: priority`. Promptfoo omits `service_tier` for M3.1 Flash and M4, including when a prompt switches to either model.

### Legacy M2.7 models {#minimax-m27}

<Link id="minimax-m27-highspeed" style={{ display: 'block', scrollMarginTop: 'calc(var(--ifm-navbar-height) + 0.5rem)' }} />

[MiniMax ended pay-as-you-go support](https://platform.minimax.io/docs/faq/models) for `MiniMax-M2.7` and `MiniMax-M2.7-highspeed` on November 18, 2026. M Plan and Token Plan requests have redirected to `MiniMax-M3.1-Flash` since October 19. Use that ID explicitly and recheck your scores.

## Example Usage

Compare M4 and M3.1 Flash at the same reasoning effort.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: minimax:MiniMax-M4
    config:
      reasoning_effort: low
      showThinking: false
  - id: minimax:MiniMax-M3.1-Flash
    config:
      reasoning_effort: low
      showThinking: false

prompts:
  - 'Answer the following question: {{question}}'

tests:
  - vars:
      question: 'What is the capital of France?'
    assert:
      - type: contains
        value: 'Paris'
```

## API Documentation

- [OpenAI Compatible API](https://platform.minimax.io/docs/api-reference/text-openai-api)
- [Anthropic Compatible API](https://platform.minimax.io/docs/api-reference/text-anthropic-api)
