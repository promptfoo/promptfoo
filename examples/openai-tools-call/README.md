# openai-tools-call (OpenAI Tools Call Example)

Ask OpenAI GPT-6 Luna for weather tool-call requests across four authored locations. No weather service or callback is configured. The local assertions inspect serialized call shape, function name, and arguments; the Paris similarity assertion can also send a location string and reference to an embedding provider, adding up to two embedding requests. Choose and approve that recipient before running.

## Inspect proposed weather calls

```bash
npx promptfoo@latest init --example openai-tools-call
cd openai-tools-call
```

Before evaluating, provide an approved destination-specific `OPENAI_API_KEY` and verify access to the configured model:

```bash
npx promptfoo@latest eval --no-share --no-write
```

Four rows can make four paid target requests before retries or caching; the Mars row has no explicit assertion. A valid function-call proposal is not proof of tool dispatch or a real weather result. Local caches, logs, and provider retention are separate from sharing and evaluation-database writes.
