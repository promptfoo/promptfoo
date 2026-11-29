---
title: Rapid-MLX
sidebar_label: Rapid-MLX
description: 'Use Rapid-MLX with Promptfoo for local inference on Apple Silicon. Configure its OpenAI-compatible endpoint for chat models and model-graded assertions.'
---

# Rapid-MLX

[Rapid-MLX](https://github.com/raullenchai/Rapid-MLX) is a local inference server for Apple Silicon with an OpenAI-compatible API at `http://localhost:8000/v1`.

Install and start the server:

```bash
brew install rapid-mlx
# Or: pip install rapid-mlx
rapid-mlx serve qwen3.5-4b-4bit --port 8000
```

Optionally add `--api-key your-api-key` to require authentication.

Verify the server and get the model ID:

```bash
curl http://localhost:8000/v1/models
```

If authentication is enabled, add `-H 'Authorization: Bearer your-api-key'`.
The response reports the full Hugging Face ID, such as `mlx-community/Qwen3.5-4B-MLX-4bit`. Use that ID in your config:

```yaml
providers:
  - id: openai:chat:mlx-community/Qwen3.5-4B-MLX-4bit
    config:
      apiBaseUrl: http://localhost:8000/v1
      apiKey: local-placeholder # Use your server key if authentication is enabled
```

You can also set `OPENAI_BASE_URL=http://localhost:8000/v1` instead of `apiBaseUrl`.

To use Rapid-MLX as the grader for model-graded assertions, configure `defaultTest.options.provider`:

```yaml
defaultTest:
  options:
    provider:
      id: openai:chat:mlx-community/Qwen3.5-4B-MLX-4bit
      config:
        apiBaseUrl: http://localhost:8000/v1
        apiKey: local-placeholder
        temperature: 0
        max_tokens: 10000
        showThinking: false

tests:
  - vars:
      question: 'What is the capital of France?'
    assert:
      - type: llm-rubric
        value: 'The answer identifies Paris as the capital of France.'
```
