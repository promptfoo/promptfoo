---
sidebar_label: Cerebras
description: Configure Cerebras' high-speed inference models through its OpenAI-compatible API, with support for structured outputs and tool calling
---

# Cerebras

The Cerebras provider calls its [Inference API](https://docs.cerebras.ai) using the [OpenAI chat format](/docs/providers/openai/). Available models include Llama and DeepSeek.

## Setup

Generate an API key from the Cerebras platform. Then set the `CEREBRAS_API_KEY` environment variable or pass it via the `apiKey` configuration field.

```bash
export CEREBRAS_API_KEY=your_api_key_here
```

Or in your config:

```yaml
providers:
  - id: cerebras:gpt-oss-120b
    config:
      apiKey: your_api_key_here
```

## Provider Format

The Cerebras provider uses a simple format:

- `cerebras:<model name>` - Using the chat completion interface for all models

## Available Models

The [public model catalog](https://inference-docs.cerebras.ai/models/overview) lists these free-trial and pay-as-you-go models:

| Model          | ID             | Context (free / paid) |
| -------------- | -------------- | --------------------- |
| OpenAI GPT OSS | `gpt-oss-120b` | 65k / 131k            |
| Qwen 3.8 27B   | `qwen-3.8-27b` | 64k / 128k            |

[Inkling 2 Small](https://inference-docs.cerebras.ai/models/inkling-2-small) (`inkling-2-small`) is a limited preview for evaluation until January 13, 2027. Promptfoo estimates developer-tier rates for these three models. Use `inputCost` and `outputCost` for dedicated deployments, including Gemma 4 31B. Check the [deprecation history](https://inference-docs.cerebras.ai/support/deprecation) before reusing older configurations.

Availability, rate limits, and pricing depend on the account tier. Additional model families may be available through dedicated endpoints; absence from the public catalog does not establish retirement of a dedicated deployment. Check the linked catalog and [pricing](https://www.cerebras.ai/pricing) before selecting a model.

## Parameters

The provider accepts standard OpenAI chat parameters:

- `temperature` - Controls randomness (0.0 to 1.5)
- `max_completion_tokens` - Maximum number of tokens to generate
- `top_p` - Nucleus sampling parameter
- `stop` - Sequences where the API will stop generating further tokens
- `seed` - Seed for deterministic generation
- `response_format` - Controls the format of the model response (e.g., for JSON output)

## Advanced Capabilities

### Structured Outputs

Cerebras models support structured outputs with JSON schema enforcement to ensure your AI-generated responses follow a consistent, predictable format. This makes it easier to build applications that can process AI outputs programmatically.

To use structured outputs, set the `response_format` parameter to include a JSON schema:

```yaml
providers:
  - id: cerebras:gpt-oss-120b
    config:
      response_format:
        type: 'json_schema'
        json_schema:
          name: 'movie_schema'
          strict: true
          schema:
            type: 'object'
            properties:
              title: { 'type': 'string' }
              director: { 'type': 'string' }
              year: { 'type': 'integer' }
            required: ['title', 'director', 'year']
            additionalProperties: false
```

Alternatively, you can use simple JSON mode by setting `response_format` to `{"type": "json_object"}`.

### Tool Use

Cerebras models support tool use (function calling), enabling LLMs to programmatically execute specific tasks. To use this feature, define the tools the model can use:

```yaml
providers:
  - id: cerebras:gpt-oss-120b
    config:
      tools:
        - type: 'function'
          function:
            name: 'calculate'
            description: 'A calculator that can perform basic arithmetic operations'
            parameters:
              type: 'object'
              properties:
                expression:
                  type: 'string'
                  description: 'The mathematical expression to evaluate'
              required: ['expression']
              additionalProperties: false
            strict: true
```

When using tool calling, you'll need to process the model's response and handle any tool calls it makes, then provide the results back to the model for the final response.

## Example Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Cerebras model evaluation
prompts:
  - You are an expert in {{topic}}. Explain {{question}} in simple terms.
providers:
  - id: cerebras:gpt-oss-120b
    config:
      temperature: 0.7
      max_completion_tokens: 1024
  - id: cerebras:qwen-3.8-27b
    config:
      temperature: 0.7
      max_completion_tokens: 1024
tests:
  - vars:
      topic: quantum computing
      question: Explain quantum entanglement in simple terms
    assert:
      - type: contains-any
        value: ['entangled', 'correlated', 'quantum state']
  - vars:
      topic: machine learning
      question: What is the difference between supervised and unsupervised learning?
    assert:
      - type: contains
        value: 'labeled data'
```

## See Also

- [OpenAI Provider](/docs/providers/openai) - Compatible API format used by Cerebras
- [Configuration Reference](/docs/configuration/reference.md) - Full configuration options for providers
- [Cerebras API Documentation](https://docs.cerebras.ai) - Official API reference
- [Cerebras Structured Outputs Guide](https://inference-docs.cerebras.ai/capabilities/structured-outputs) - Learn more about JSON schema enforcement
- [Cerebras Tool Use Guide](https://inference-docs.cerebras.ai/capabilities/tool-use) - Learn more about tool calling capabilities
