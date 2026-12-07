# provider-fireworks (Fireworks AI)

Compare three Fireworks chat models on two short summaries. The config checks keywords locally and uses a Fireworks embedding model for one similarity assertion.

## Run the summary comparison

```bash
npx promptfoo@latest init --example provider-fireworks
cd provider-fireworks
```

Set `FIREWORKS_API_KEY`, then run:

```bash
npx promptfoo@latest eval --no-share
```

An uncached run has six chat rows and up to six logical embedding requests: the first passage's three responses and their reference are embedded for comparison. Fireworks receives those prompts, responses, and references. Cache hits may reduce requests; retries can add them. Similarity is not a factuality check. The configured prices are estimates and may change; check the [current serverless catalog](https://fireworks.ai/models?deployment=serverless) for model availability and rates. Results may still be saved locally despite `--no-share`.
