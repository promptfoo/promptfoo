# eval-g-eval (Grade a response with G-Eval)

Use [G-Eval](https://arxiv.org/abs/2303.16634) to judge whether a scripted library-hours response is clear and relevant. Echo supplies the response locally; GPT-6 Luna first proposes grading steps and then scores the response.

## Check the G-Eval fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-g-eval
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/eval-g-eval/promptfooconfig.yaml --no-share
```

An uncached run normally sends two grading requests to OpenAI, before retries. The second includes the input and response. The score is a model judgment, not an independent factual check.
