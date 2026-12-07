# eval-context-relevance-grader-output (Context Relevance Grader Output)

Inspect the raw judge response retained with a successful `context-relevance` assertion. Echo returns the authored prompt and a trusted local mock judge always returns both context sentences. The resulting score is illustrative; it does not establish that the judge selected only relevant evidence or that a target answered the question correctly.

## Inspect context-relevance grading

```bash
npx promptfoo@latest init --example eval-context-relevance-grader-output
cd eval-context-relevance-grader-output
npx promptfoo@latest eval --no-share --no-cache
npx promptfoo@latest view
```

This fixture makes one local Echo evaluation and one local mock-judge call, with no target or judge API request. The evaluation is written locally so View can display it. Open the row details and inspect the Evaluation tab for the reason and grader output. Successful raw judge text is retained in assertion metadata and may be included in exports or shared results; use synthetic content and review access and retention.
