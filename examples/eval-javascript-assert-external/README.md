# eval-javascript-assert-external (JavaScript Assert External)

Grade two scripted Echo responses with a trusted external JavaScript assertion. The parent result, numeric score, named scores, and child results all derive from whether the response contains both `yellow` and `banana` or `bananas`.

## Run the external JavaScript assertion

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-javascript-assert-external
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-javascript-assert-external/promptfooconfig.yaml --no-share
```

The two target evaluations stay within Echo and the local assertion; no model or model grader is configured. JavaScript assertion files execute with the host process's privileges. The assertion does not print the prompt or variables, though Promptfoo can still store evaluation results locally and CLI startup can make separate network requests.
