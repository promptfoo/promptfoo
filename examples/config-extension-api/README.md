# config-extension-api (Custom Extension Hooks)

Run trusted Python or JavaScript hooks before and after an evaluation or an individual case. Hooks execute locally with the invoking process permissions; they can read files, alter test/result context, or send data to services if their code does so. Review them before loading them.

## Use the extension API

```bash
npx promptfoo@latest init --example config-extension-api
cd config-extension-api
export OPENAI_API_KEY='your-key'
npx promptfoo@latest eval --no-share
```

The authored example has two OpenAI target cases and one model-rubric assertion; the selected grader may receive a target response and rubric separately. Local results and hook logs can retain inputs and outputs. Use debug logging only with synthetic data because it may expose configuration, prompts, or responses.

`beforeAll` receives the suite and `beforeEach` receives the test context. `afterEach` can return or modify supported result fields before persistence; `afterAll` receives the evaluation results for further processing. A hook identifier has the form `file://hooks.py:function_name` or `file://hooks.js:functionName`. See the [extension hook reference](https://promptfoo.dev/docs/configuration/reference/#extension-hooks) for supported return fields.
