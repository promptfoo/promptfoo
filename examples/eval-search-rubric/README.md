# eval-search-rubric (Search Rubric)

Use a search-enabled grader to check whether an answer agrees with current sources.

```bash
npx promptfoo@latest init --example eval-search-rubric
cd eval-search-rubric
```

## Try it with one key

Set a search provider's credentials, such as `GEMINI_API_KEY` or `OPENAI_API_KEY`. Run the small config to check two fixed claims against the Node.js release schedule.

```bash
npx promptfoo@latest eval -c simple-test.yaml --no-cache -o results.json
```

The `echo` target returns the supplied statements verbatim. The first test asks the grader to confirm the release status of Node.js 22. Its verdict depends on today's date. The second test uses `not-search-rubric` and passes when the grader rejects the claim that Node.js 10 is still supported. Look for `metadata.searchProvider` on each assertion result in `results.json` to see which grader answered.

## Compare models

The main config compares answers from Claude, GPT, Gemini, Grok, and Sonar. Set `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, and `PERPLEXITY_API_KEY`, or keep just the targets you have credentials for in `providers`.

```bash
npx promptfoo@latest eval --no-cache
```

Each target can use its own search tool to answer the question. Promptfoo selects a grader independently from the available credentials. To hold the judge fixed across runs, set `defaultTest.options.provider` to a provider with search enabled. [Grader priority and configuration](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/search-rubric/#grading-providers)
