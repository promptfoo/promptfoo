# openai-structured-output (OpenAI structured output)

Use JSON schemas inline, from trusted local files, or per test. The Responses provider parses supported structured output into an object for JavaScript assertions. Schema conformance does not establish factual correctness, and refusals or incomplete responses need separate handling.

## Evaluate schema-constrained output

```bash
npx promptfoo@latest init --example openai-structured-output
cd openai-structured-output
# Set OPENAI_API_KEY privately.
npx promptfoo@latest eval -c promptfooconfig.responses.yaml --no-share
```

The Responses configuration makes four target attempts on a cache miss (two models × two rows). The optional Chat comparison makes eight (four × two), and `per-test-schema.yaml` makes four. No separate hosted judge is configured. Running all three, retries, or disabling cache can add charges. OpenAI receives the prompts and schemas; eval results may be stored locally. The Chat comparison includes deprecated GPT-4.1 variants scheduled to shut down January 14, 2027.

See the [OpenAI structured-output guide](https://www.promptfoo.dev/docs/providers/openai/#using-response_format).
