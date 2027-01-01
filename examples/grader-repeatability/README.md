# grader-repeatability (Repeated Judging of Fixed Answers)

Measure how consistently an LLM judge grades the same answer. The `echo` target returns a saved candidate unchanged, so only the rubric grader makes model requests. Each of three cases runs five times, for 15 grading calls before any retries. These calls can incur charges.

## Run the example

```sh
npx promptfoo@latest init --example grader-repeatability
cd grader-repeatability
export OPENAI_API_KEY=your_key
npx promptfoo@latest eval --no-cache -o results.json
```

Adjust `evaluateOptions.repeat` or override it with `--repeat 10`. Use `--no-cache` for fresh judgments. Each repetition reruns the whole test, so replacing `echo` with a model can also change the answer.

Start with `results.repeatStability` in `results.json`. If a reply passes three times and fails twice, check its rows in `results.results` before concluding the judge disagreed with itself. A malformed grading response can appear as a failed assertion even when the CLI reports zero execution errors.

Compare `gradingResult.pass` for the same `vars.candidate` only after excluding execution errors (`failureReason: 2`) and rows with `metadata.graderError: true` on the grade or any `gradingResult.componentResults` entry. Use the polite and rude controls to check whether consistent verdicts also match the rubric.
