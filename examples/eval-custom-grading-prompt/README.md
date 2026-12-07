# eval-custom-grading-prompt (Custom Grading Prompt)

Use a custom model-grading prompt to score one scripted answer against three explicit criteria. The grader must award all three points to pass; it is not instructed to pass every answer.

## Run the grading-prompt fixture

Hold `npx promptfoo@latest init --example eval-custom-grading-prompt` for release 0.126.0: the released grading setup differs from the corrected three-criterion fixture. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
export OPENAI_API_KEY=your_openai_key
npm run local -- eval -c examples/eval-custom-grading-prompt/promptfooconfig.yaml --no-cache --no-share
```

Echo supplies the fixed answer locally. One uncached OpenAI GPT-6 Luna grading call receives the answer and the three criteria; there is no hosted target call. Model grades can vary, and reruns or retries can add cost. Results may be stored locally.
