---
title: Rapid-MLX
sidebar_label: Rapid-MLX
description: Run a local chat model on Apple silicon with Rapid-MLX. Configure Promptfoo to send requests and grade responses through the same OpenAI-compatible endpoint.
---

# Rapid-MLX

Install [Rapid-MLX](https://github.com/raullenchai/Rapid-MLX) on a Mac with Apple silicon and start the server.

```bash
brew install rapid-mlx  # Or use pip install rapid-mlx with Python 3.12+
rapid-mlx serve qwen3.5-4b-4bit --port 8000
```

In another terminal, check the model ID.

```bash
curl http://localhost:8000/v1/models
```

Use the returned ID after `openai:chat:`. This example reuses the local model as the [grader](/docs/configuration/expected-outputs/model-graded/) for the `llm-rubric` assertion.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'What is the capital of France?'

providers:
  - &local
    id: openai:chat:mlx-community/Qwen3.5-4B-MLX-4bit
    config:
      apiBaseUrl: http://localhost:8000/v1
      apiKey: local-placeholder
      headers:
        OpenAI-Organization: ''
      max_tokens: 10000
      temperature: 0
      showThinking: false

defaultTest:
  options:
    provider: *local

tests:
  - assert:
      - type: llm-rubric
        value: The answer identifies Paris as the capital of France.
```

Run `npx promptfoo@latest eval` from the directory containing the file. You can also omit `apiBaseUrl` and set `OPENAI_BASE_URL=http://localhost:8000/v1` as the default endpoint.

The placeholder key and empty organization header prevent the [OpenAI provider](/docs/providers/openai/) from sending inherited credentials to the local server. To require authentication, set `RAPID_MLX_API_KEY` in both terminals before starting Rapid-MLX. Replace `apiKey: local-placeholder` with `apiKeyEnvar: RAPID_MLX_API_KEY` and add `-H "Authorization: Bearer $RAPID_MLX_API_KEY"` to the curl command.
