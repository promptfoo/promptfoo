# grader-repeatability (Repeated Judging of Fixed Answers)

Measure how consistently an LLM judge grades the same answer. The `echo` target returns a saved candidate unchanged, so only the rubric grader makes model requests. Each of three cases runs five times, for 15 billable grading requests.

## Run the example

```sh
npx promptfoo@latest init --example grader-repeatability
cd grader-repeatability
export OPENAI_API_KEY=your_key
npx promptfoo@latest eval --no-cache -o results.json
```

Adjust `evaluateOptions.repeat` or override it with `--repeat 10`. Use `--no-cache` for fresh judgments. Each repetition reruns the whole test, so replacing `echo` with a model can also change the answer.

In `results.json`, group `results.results` by candidate. Exclude rows with `failureReason: 2` or a `gradingResult.componentResults` entry tagged `metadata.graderError: true`. Compare `gradingResult.pass` across completed runs. If the same reply passes three times and fails twice, the judge disagreed with itself. Use the polite and rude controls to check whether consistent verdicts also match the rubric.
