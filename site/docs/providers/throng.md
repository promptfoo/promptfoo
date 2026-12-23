---
title: Throng
description: Evaluate repository-aware Throng plans using local Ollama models and promptfoo assertions.
---

# Throng

Use [Throng](https://github.com/Mattbusel/throng) to compare how well different models plan changes against the same repository. Each uncached evaluation starts a fresh Throng session in plan mode. Promptfoo grades the final plan text, excluding intermediate tool events. An incomplete turn or nonzero exit fails the call.

## Setup

Install [mise](https://mise.jdx.dev/) on your PATH and start Ollama with a local model that supports tool calls. Set the provider ID to `throng:plan:ollama/<model>`, including the model tag if needed:

```yaml
providers:
  - throng:plan:ollama/qwen3.5:9b
```

For an Ollama server on a different port, set `OLLAMA_HOST` (for example, `http://127.0.0.1:11435`) in the provider or suite `env`. You can also set `THRONG_OLLAMA_THINK=1` to enable thinking. Provider settings take precedence over suite settings, which override environment files and the shell for these two variables.

Set `PROMPTFOO_THRONG_ROOT` in the invoking shell before starting promptfoo (or before importing the library). Use the absolute path of the trusted checkout you want the agent to inspect. Provider settings, suite settings and environment files loaded by promptfoo cannot grant or replace this approval. Without this setting the provider returns an error before launching mise. Use `--no-cache` to retest after changing the checkout.

```sh
PROMPTFOO_THRONG_ROOT=/absolute/path/to/project npx promptfoo eval --no-cache
```

## Execution and data handling

Selecting this provider with the root set authorizes mise to download and execute the [Throng 0.5.20 release](https://github.com/Mattbusel/throng/releases/tag/v0.5.20). The provider disables mise project configuration and sends the prompt through stdin. The agent has a five-minute timeout and an 8 MiB output limit.

Use only trusted evaluations and checkouts. Plan mode prevents applying changes but is not a sandbox. Throng can read repository context and send it with your prompt to the configured Ollama service. Verify the endpoint and model run locally before using private data. Throng may retain session data locally and promptfoo stores evaluation results.

See the [example evaluation](https://github.com/promptfoo/promptfoo/tree/main/examples/throng).
