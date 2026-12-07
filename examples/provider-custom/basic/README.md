# provider-custom/basic (CommonJS Provider)

The configuration loads `customProvider.cjs`, combines two prompt templates with two CSV test rows, and sends the four rendered prompts to OpenAI's Chat Completions API using `OPENAI_API_KEY`. The provider is trusted local JavaScript, and its `fetchWithCache` call can cache API responses; Promptfoo can also retain evaluation results locally.

## Inspect the custom provider fixture

`npx promptfoo@latest init --example provider-custom/basic` tries the installed version’s tag, then `main`; it does not copy this checkout. The commands below use the checkout's config and provider; the provider separately imports the installed Promptfoo package for its cache API. Run from the repository root.

With the [source-checkout prerequisites](../../README.md) installed:

```bash
npm install --prefix examples/provider-custom/basic promptfoo@latest
export OPENAI_API_KEY=your_openai_key
npm run local -- eval -c examples/provider-custom/basic/promptfooconfig.yaml --no-cache --no-share
```

With `--no-cache`, this makes four paid target requests in an uncached run. The example has no separate model grader. Inspect the CSV and provider before substituting private input.
