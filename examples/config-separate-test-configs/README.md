# config-separate-test-configs (Separate Test Configs)

Load test cases by exact path and wildcard, mix in inline cases, and import an
assertion from a JavaScript file. Echo runs the resulting prompts locally.

## Combine the authored test files

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-separate-test-configs
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-separate-test-configs/promptfooconfig.yaml --no-share
```

The exact `tests/tests2.yaml` reference and `tests/*` glob deliberately overlap,
so those cases run twice. The imported assertion is trusted local JavaScript;
the default config does not call a hosted model or grader.
