# gated-grading (Run a Judge Only After a Shape Check)

This example puts a deterministic gate and an expensive judge in one async JavaScript assertion. It awaits the JSON/schema result and returns immediately on failure. Only valid answers reach `llm-rubric`. Listing separate assertions does not establish a dependency between them.

## Run the example

```sh
npx promptfoo@latest init --example gated-grading
cd gated-grading
npm install promptfoo
export OPENAI_API_KEY=your_api_key
npx promptfoo eval --no-cache -o results.json
```

The local package supplies both the CLI and the grader's `assertions.runAssertion` API. Of the four fixed candidates, two fail the schema check. Expect exit code 100 and up to two paid OpenAI requests.

## Inspect the results

In `results.json`, each row's `gradingResult.componentResults[0].componentResults` contains the schema result and, if it passed, the judge result. The outer result preserves the judge's score, reason, token usage, and failure metadata.

Replace the schema and rubric for your task. Keep both checks inside one assertion to control their order.
