# gated-grading (Run a Judge Only After a Shape Check)

This example puts a deterministic gate and an expensive judge in one async JavaScript assertion. It awaits the JSON/schema result and returns immediately on failure. Only valid answers reach `llm-rubric`. Listing separate assertions does not establish a dependency between them.

## Run the example

```sh
npx promptfoo@latest init --example gated-grading
cd gated-grading
npm install promptfoo
export OPENAI_API_KEY=your_api_key
npx promptfoo@latest eval --no-cache -o results.json
```

The local dependency supplies the public `assertions.runAssertion` API imported by the grader. The echo target replays four fixed candidates. Two intentionally fail the shape gate and make no judge call; the other two reach the configured OpenAI grader. Expect failures and exit code 100. Grader decisions are model-dependent.

## Inspect the results

Inspect each row's `gradingResult.componentResults[0].componentResults` in the JSON export: rejected shapes contain only the gate result; valid shapes contain the gate followed by the judge result. The outer result preserves the judge's score, reason, token usage and failure metadata. A rejected shape is a failed test, not a skipped test or a successful answer.

Replace the schema and rubric for your task. For other dependencies, use the same explicit sequence inside one custom assertion. This does not pass results between separate top-level assertions or change global assertion concurrency. The example makes up to two paid judge requests per run.
