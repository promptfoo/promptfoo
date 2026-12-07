# ollama (Ollama Examples)

Start with one authored Echo canary to check the evaluation command without downloading a model or contacting Ollama. A separate configuration asks a local Ollama model to produce weather tool-call requests.

`npx promptfoo@latest init --example ollama` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/ollama/promptfooconfig.yaml --no-share --no-cache --no-write
```

The default configuration returns `OLLAMA_DEMO_CANARY` and checks it with a local equality assertion. It makes no target or judge API calls.

## Function calling with Ollama

Install [Ollama](https://ollama.com/) and obtain a compatible model before running the separate configuration. A model pull contacts the registry and can require substantial disk space and memory.

```bash
ollama pull llama3.2:1b
npm run local -- eval -c examples/ollama/promptfooconfig.function-calling.yaml --no-share
```

This sends three authored weather requests to the configured Ollama endpoint. The assertions inspect requested function names and arguments; they do not call a weather service or prove that a backend action occurred. A passing result depends on the installed model and its tool format.

A provider-level `env` override can select another Ollama endpoint. Verify the recipient before sending prompts or an `OLLAMA_API_KEY` to a remote server:

```yaml
providers:
  - id: ollama:chat:llama3.2
    env:
      OLLAMA_BASE_URL: http://127.0.0.1:11434
```

A run without `--no-write` stores evaluation results locally. `--no-share` does not remove those results or cache entries.
