# eval-javascript-assert-params (JavaScript Assertion Parameters)

The default Echo case runs the same trusted local `assert-length.js` twice with assertion-local `config.minLength` values of 5 and 20. The script reads those values from `context.config`; the 26-character synthetic reply meets both thresholds. The script also reports the raw character count as its score, so that score is not normalized to a 0–1 grading scale. `promptfooconfig.test-vars.yaml` shows the alternative of keeping both thresholds in test-wide variables, which requires distinct variable names.

## Check JavaScript assertion parameters

```bash
npx promptfoo@latest init --example eval-javascript-assert-params
cd eval-javascript-assert-params
npx promptfoo@latest eval -c promptfooconfig.yaml --no-share
```

The Echo target and assertions do not call a hosted model. The JavaScript file executes as trusted host code; a custom assertion could contact other services even though this one does not. Local evaluation storage is separate from sharing.
