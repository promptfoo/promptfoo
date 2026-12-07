# config-tests-per-provider (Provider Filters)

Use a test's `providers` field to select which configured provider runs it. The example has three tests and two OpenAI routes: the quick-facts test runs only on `fast-model`, the reasoning test only on `smart-model`, and the unfiltered basic test on both. That produces four target rows, rather than the six-row cross-product.

## Select cases for each provider

`npx promptfoo@latest init --example config-tests-per-provider` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root.

```bash
export OPENAI_API_KEY=your_openai_key
npm run local -- eval -c examples/config-tests-per-provider/promptfooconfig.yaml --no-cache --no-share
```

An uncached run makes four OpenAI target requests and normally one separate rubric-grading request for the reasoning case. With the documented OpenAI key and no override, that grader is OpenAI `gpt-6-sol` and receives the response and rubric. An explicit grader override or a change to the OpenAI credentials can change that route. Provider filters can match labels, IDs, or supported wildcard patterns; a test-level filter overrides `defaultTest.providers`. Results may persist locally.
