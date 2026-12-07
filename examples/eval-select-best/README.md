# eval-select-best (Select Best Example)

Ask GPT-6 Luna to choose between two scripted answers using a stated fictional fact. Echo supplies the candidates; the selection is a model judgment, not an independent factual verification.

## Check the selection fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-select-best
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
export OPENAI_API_KEY=your_openai_key
npm run local -- eval -c examples/eval-select-best/promptfooconfig.yaml --no-share
```

The run evaluates two Echo outputs and normally makes one paid OpenAI grading call containing both outputs and the selection criterion. The chosen row passes and the unchosen row fails by design, so the evaluation can exit nonzero. Check that exactly one row was selected and that neither row reports a grader or provider error; a missing key, outage or malformed verdict can fail both rows. Retries and reruns can add requests; results may be stored locally.
