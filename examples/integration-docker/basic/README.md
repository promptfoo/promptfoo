# integration-docker/basic (Docker Comparison)

Run authored factual prompts against models served by Docker Model Runner. The simple configuration uses one local target and a string check. The advanced configuration uses four local targets, a separate local text judge, and a local embedding model. Pulling models contacts the configured registry and consumes disk space; the evaluation can still share results to Cloud unless sharing is disabled.

## Getting Started

```bash
npx promptfoo@latest init --example integration-docker/basic
cd integration-docker/basic
```

Enable [Docker Model Runner](https://docs.docker.com/ai/model-runner/) and pull the models you intend to test. For the simple configuration:

```bash
docker model pull ai/llama3.2:3B-Q4_K_M
```

The advanced configuration also requires `ai/gemma3:4B-Q4_K_M`, `ai/phi4:14B-Q4_K_M`, `ai/deepseek-r1-distill-llama:8B-Q4_K_M`, the `ai/smollm3:Q4_K_M` text judge, and `ai/mxbai-embed-large:335M-F16` embeddings. Check current registry sizes and hardware requirements before pulling them.

## Simple Example

```bash
npx promptfoo@latest eval -c promptfooconfig.comparison.simple.yaml --no-share
```

This runs one target case and checks for a substring.

## Advanced Example

```bash
npx promptfoo@latest eval -c promptfooconfig.comparison.advanced.yaml --no-share
```

With successful uncached requests, this uses four target evaluations, four text-judge calls, and eight embedding calls. A rubric or similarity score is a judgment about the authored prompt and reference, not a complete factuality measurement. `--no-share` leaves local results and any configured cache intact.
