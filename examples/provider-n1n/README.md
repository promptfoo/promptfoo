# provider-n1n (n1n Chat Evaluation)

Connect n1n through promptfoo's OpenAI-compatible chat provider. The model name is sent to the gateway; choose a model available to your n1n account.

## Run the example

```sh
npx promptfoo@latest init --example provider-n1n
cd provider-n1n
export N1N_API_KEY=your_n1n_key
npx promptfoo@latest eval --no-cache -o results.json
```

The example explicitly selects the Chat Completions API, the n1n base URL, and a dedicated key variable. It does not require an OpenAI account or `OPENAI_API_KEY`. Requests are sent to n1n and can consume account credits.

Change the model after `openai:chat:` and the provider label to compare other gateway models. Check your account's endpoint and model access against [n1n's integration guide](https://explore.n1n.ai/blog/running-claude-code-cursor-codex-cli-single-api-key-2026-10-08). Keep `/v1` in `apiBaseUrl`; change that URL if your account uses a regional or private endpoint.

Inspect exported `success`, `score`, `error`, token usage and outputs. Model-name-based cost estimates can reflect the original vendor's prices rather than your gateway billing; set explicit per-token `config.cost` rates when you need n1n-specific estimates.

This example covers chat. It does not claim compatibility with n1n's separate image, audio or video endpoints. Use the generic HTTP provider for endpoints with a different request/response contract.
