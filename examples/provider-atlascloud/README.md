# provider-atlascloud (Atlas Cloud Example)

Send two authored questions to the configured Atlas Cloud DeepSeek route and apply local substring assertions. An uncached run can make two paid target requests and no judge calls. Atlas Cloud, and any upstream service it routes to, receive the prompts and responses. Verify the exact model ID and current deployment before running.

## Evaluate the two questions

```bash
npx promptfoo@latest init --example provider-atlascloud
cd provider-atlascloud
```

Provide a destination-specific `ATLASCLOUD_API_KEY`, then run:

```bash
npx promptfoo@latest eval -c promptfooconfig.yaml --no-share --no-write
```

The adapter defaults to `https://api.atlascloud.ai/v1`. A custom `apiBaseUrl` is a new credential and prompt recipient; verify it and use a dedicated key via `apiKeyEnvar`. Because this adapter inherits OpenAI-compatible header handling, an ambient `OPENAI_ORGANIZATION` value can also be sent; remove unrelated OpenAI environment settings from the process. The assertions check text only, and the flags do not control upstream retention, caches, or logs.
