---
title: Novita Provider
sidebar_label: Novita
sidebar_position: 57
description: Use Novita's OpenAI-compatible API in Promptfoo to evaluate chat, completion, and embedding models with authenticated, configurable provider endpoints.
---

# Novita

The `novita` provider routes Promptfoo's OpenAI-compatible provider stack to [Novita](https://novita.ai).

## Setup

Set the `NOVITA_API_KEY` environment variable:

```bash
export NOVITA_API_KEY=your_api_key_here
```

You can also pass `apiKey` directly in provider configuration when needed.

## Provider Formats

```text
novita:<model_name>                # chat provider shorthand
novita:chat:<model_name>           # chat completions
novita:completion:<model_name>     # text completions
novita:embedding:<model_name>      # embeddings
```

The shorthand form defaults to chat mode.

## Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: novita:chat:deepseek/deepseek-v4.1-flash-1214
    config:
      temperature: 0.7
      max_tokens: 8192

prompts:
  - 'Explain {{topic}} in one paragraph.'

tests:
  - vars:
      topic: retrieval augmented generation
```

Novita accepts OpenAI options such as `temperature`, `max_tokens`, and `top_p`.
Chat and completion requests default to `temperature: 1`; set it to `0` for less variation.

Promptfoo uses `https://api.novita.ai/openai/v1` by default.
An alternate endpoint receives the prompt and bearer credential. For a verified, separately authorized proxy, use a destination-specific selector; the placeholder below is intentionally nonresolving:

```yaml
providers:
  - id: novita:chat:deepseek/deepseek-v4.1-flash-1214
    config:
      apiBaseUrl: https://novita-gateway.example.invalid/openai/v1
      apiKeyEnvar: MY_NOVITA_PROXY_KEY
```

A missing selected key does not fall back to `NOVITA_API_KEY`. Do not rely on this for redirect protection; restrict unexpected destinations separately.

For the API contract and available models, see Novita's
[chat completion API](https://novita.ai/docs/api-reference/model-apis-llm-create-chat-completion),
[completion API](https://novita.ai/docs/api-reference/model-apis-llm-create-completion),
[embeddings API](https://novita.ai/docs/api-reference/model-apis-llm-create-embeddings),
and [list models API](https://novita.ai/docs/api-reference/model-apis-llm-list-models).

## Example

Initialize the bundled example:

```bash
npx promptfoo@latest init --example provider-novita
```

The example checks whether one hosted Novita response contains `Paris`. That substring check does not establish general factual accuracy. Novita and its selected model service receive the prompt; run with `--no-share` if results should not be uploaded to Promptfoo Cloud.
