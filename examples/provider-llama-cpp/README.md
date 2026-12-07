# provider-llama-cpp (Getting Started with Promptfoo and llama.cpp)

Compare ten raw prompt formats against a model you run with [llama.cpp](https://github.com/ggml-org/llama.cpp). The bundled `answer-relevance` assertion also uses separately configured or default text and embedding graders, which can be hosted services.

## Run the local prompt comparison

```bash
npx promptfoo@latest init --example provider-llama-cpp
cd provider-llama-cpp
```

Install llama.cpp, obtain a compatible GGUF model you are authorized to use, then start its server bound to loopback:

```bash
llama-server -m /path/to/model.gguf --host 127.0.0.1 --port 8080
```

In a second terminal, set the actual adapter endpoint and run:

```bash
export LLAMA_BASE_URL=http://127.0.0.1:8080
npx promptfoo@latest eval --no-share --no-cache
```

The adapter reads `LLAMA_BASE_URL`; the example's `config.baseUrl` does not override it. Ten target requests go to the local server. Each answer-relevance check can make three text-grader requests and four embedding requests, for up to 30 and 40 logical calls respectively. Those graders receive the generated answer or questions and prompt-derived text; configure them explicitly before using private data, or remove the assertion for a local-only target run. Model downloads, package installation, and other CLI network behavior are separate.

The adapter sends each prompt without adding a model-specific chat template. `--no-cache` avoids stale eval responses when you change the server's model and can increase grader cost. `--no-share` does not disable local result storage.
