---
title: OptiQ
sidebar_label: OptiQ
sidebar_position: 60
description: 'Run promptfoo evals against MLX models on an Apple Silicon Mac through the OpenAI-compatible server in OptiQ, using the OpenAI provider with a local apiBaseUrl.'
---

# OptiQ

[OptiQ](https://mlx-optiq.com) is a free toolkit for running MLX models on Apple Silicon Macs. Its `optiq serve` command exposes an OpenAI-compatible `/v1` API, so Promptfoo connects to it through the [OpenAI provider](/docs/providers/openai/) by changing `apiBaseUrl`.

## Start the server

```bash
pip install mlx-optiq
optiq serve --model mlx-community/Qwen3.5-2B-OptiQ-4bit --port 8080
```

`curl http://localhost:8080/v1/models` lists the IDs the server accepts. Models with a thinking mode also list `:think` and `:no-think` variants.

## Configure Promptfoo

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Answer in one word: what is the capital of {{country}}?'

providers:
  - id: openai:chat:mlx-community/Qwen3.5-2B-OptiQ-4bit:no-think
    config:
      apiBaseUrl: http://localhost:8080/v1
      apiKey: sk-optiq-local
      headers:
        OpenAI-Organization: ''

tests:
  - vars:
      country: France
    assert:
      - type: icontains
        value: Paris
```

Run `npx promptfoo@latest eval`. The example uses OptiQ's local default key. If you started the server with a custom key, replace `apiKey: sk-optiq-local` with `apiKeyEnvar: OPTIQ_API_KEY` and set that variable in the eval shell.
