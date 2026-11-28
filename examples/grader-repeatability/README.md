# grader-repeatability (Repeated Judging of Fixed Answers)

Measure how consistently an LLM judge grades the same answer. The `echo` target returns a saved candidate unchanged, so only the rubric grader makes model requests. Each of three cases runs five times.

## Run the example

```sh
npx promptfoo@latest init --example grader-repeatability
cd grader-repeatability
export OPENAI_API_KEY=your_key
npx promptfoo@latest eval --no-cache -o results.json
```

This run makes 15 grading requests and consumes provider credits. Set `evaluateOptions.repeat` to control the number of repetitions, or override it with `--repeat 10`. Keep `--no-cache` so cached grader responses cannot stand in for fresh judgments.

Inspect repeated rows for each case in the results viewer or exported JSON. A case that passes some repetitions and fails others has an unstable verdict under this configuration. Keep execution errors separate from pass/fail disagreement; inspect each result's `error` and `gradingResult`. The clearly polite/rude cases are controls, not guarantees about the selected judge. A consistently wrong judge is still consistent.

To study target-generation variability instead, replace `echo` with your target model and change the prompt to a generation task. Repeating that config reruns both generation and grading, so differences cannot be attributed solely to the judge. To isolate judging, save candidate outputs and return to the fixed-answer setup here.

A small number of repetitions can reveal disagreement but cannot establish a precise error rate. Use the same rubric, model configuration and saved answers when comparing judge versions. `repeat` applies to the whole test case; this example does not introduce separate grader-only retry settings.
