---
title: Docker Model Runner
sidebar_label: Docker Model Runner
description: Configure Docker Model Runner as a Promptfoo chat, completion, or embedding target, verify installed models, and separate model pulls from local inference.
---

# Docker Model Runner

[Docker Model Runner](https://docs.docker.com/ai/model-runner/) serves models through a local OpenAI-compatible endpoint. Pulling model artifacts contacts Docker Hub or another configured registry; local inference does not by itself prevent telemetry, eval persistence, Cloud sharing, or requests from hosted graders.

## Quick Start

1. Enable Docker Model Runner in Docker Desktop or Docker Engine per https://docs.docker.com/ai/model-runner/#enable-docker-model-runner.
2. Use the Docker Model Runner CLI to pull `ai/llama3.2:3B-Q4_K_M`

```bash
docker model pull ai/llama3.2:3B-Q4_K_M
```

3. Save and review a local config:

```yaml title="promptfooconfig.yaml"
prompts:
  - Reply with a short greeting.
providers:
  - docker:chat:ai/llama3.2:3B-Q4_K_M
tests:
  - assert:
      - type: javascript
        value: typeof output === 'string' && output.trim().length > 0
```

Run `npx promptfoo@latest eval --no-share`. Each target call first checks the runner's model list, then sends the generation request; a cache hit may avoid generation. No hosted grader is configured. Review any externally supplied configuration locally before evaluating it, since Promptfoo configuration can execute extensions and load other resources.

## Models

```
docker:chat:<model_name>
docker:completion:<model_name>
docker:embeddings:<model_name>
docker:embedding:<model_name>  # Alias for embeddings
docker:<model_name>            # Defaults to chat
```

Note: Both `docker:embedding:` and `docker:embeddings:` prefixes are supported for embedding models and will work identically.

For a list of curated models on Docker Hub, visit the [Docker Hub Models page](https://hub.docker.com/u/ai).

### Hugging Face Models

Docker Model Runner can pull supported models from Hugging Face (i.e. models in GGUF format). For a complete list of all supported models on Hugging Face, visit this [HF search page](https://huggingface.co/models?apps=docker-model-runner&sort=trending).

```
docker:chat:hf.co/<model_name>
docker:completion:hf.co/<model_name>
docker:embeddings:hf.co/<model_name>
docker:embedding:hf.co/<model_name>  # Alias for embeddings
docker:hf.co/<model_name>             # Defaults to chat
```

## Configuration

Configure the provider in your promptfoo configuration file:

```yaml
providers:
  - id: docker:ai/smollm3:Q4_K_M
    config:
      temperature: 0.7
```

### Configuration Options

Supported environment variables:

- `DOCKER_MODEL_RUNNER_BASE_URL` - (optional) protocol, host name, and port. Defaults to `http://localhost:12434`; a trailing slash is optional. Set to `http://model-runner.docker.internal` when running within a container.
- `DOCKER_MODEL_RUNNER_API_KEY` - (optional) api key that is passed as the Bearer token in the Authorization Header when calling the API. Defaults to `dmr` to satisfy OpenAI API validation (not used by Docker Model Runner).

The selected base URL receives the prompt and configured runner bearer token. Changing it can route both to another host; the shared adapter may also forward `OPENAI_ORGANIZATION`, so unset that variable unless deliberately intended. Promptfoo consumes a complete JSON response and does not expose streaming through this adapter. Standard OpenAI-compatible parameters include:

| Parameter           | Description                                  |
| ------------------- | -------------------------------------------- |
| `temperature`       | Controls randomness (0.0 to 2.0)             |
| `max_tokens`        | Maximum number of tokens to generate         |
| `top_p`             | Nucleus sampling parameter                   |
| `frequency_penalty` | Penalizes frequent tokens                    |
| `presence_penalty`  | Penalizes new tokens based on presence       |
| `stop`              | Sequences where the API will stop generating |

## Notes

- To conserve system resources, consider running evals serially with `promptfoo eval -j 1`.
