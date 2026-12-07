# openai-function-call (Legacy OpenAI Chat function-call validation)

Compare externally defined and inline legacy Chat Completions `functions` schemas. The models propose weather-function names and arguments; no weather service or local callback is executed. A valid proposal is not evidence that an external action occurred.

## Compare function schemas

```bash
npx promptfoo@latest init --example openai-function-call
cd openai-function-call
# Set OPENAI_API_KEY privately.
npx promptfoo@latest eval --no-share
```

The configuration has two providers and four test rows: eight target attempts on an uncached run. The New York similarity assertion can additionally send proposed location text and its reference to an embedding provider, normally making two embedding requests per evaluated provider. Charges, local result storage, and vendor retention still apply.

For new integrations, see the [Responses API function-calling example](../openai-responses/README.md#function-calling-promptfooconfigfunction-callyaml).
