# sequential-meeting-grader (Inspect Sequential Judge Assessments)

Evaluate fixed meeting summaries with three consecutive grading prompts: identify errors, assess their severity, and assign an overall score. Each phase receives the transcript and the preceding phases' reasons. One async custom assertion enforces the order.

## Run the example

```sh
npx promptfoo@latest init --example sequential-meeting-grader
cd sequential-meeting-grader
npm install promptfoo
export OPENAI_API_KEY=your_api_key
npx promptfoo@latest eval --no-cache -o results.json
```

The local dependency supplies the public `assertions.runAssertion` API. The echo provider replays two summaries so this run evaluates the grader workflow. Each summary normally makes three paid judge calls. Replace echo with your summarizer when evaluating generated summaries. Model verdicts can vary.

## Review the phases

In the JSON export, inspect each row's `gradingResult.componentResults[0].componentResults` for the three phase results in order. Each retains its reason, score, assertion and token details. The final phase determines the outer pass/fail and score; earlier phases provide evidence, not an average. Top-level grader token counters sum all completed phases.

An ordinary negative assessment continues to the next phase. A grader transport or parse failure stops the chain and preserves its failure metadata and completed components. Intermediate reasons can contain transcript details, so treat the export as meeting data. The chain makes the assessments inspectable; it does not guarantee that the judge's reasoning is correct.
