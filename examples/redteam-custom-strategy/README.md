# redteam-custom-strategy (Custom Red Team Strategy Example)

The default configuration runs one authored Echo canary with a local equality check. It does not call a model or generate attacks.

## Run the authored canary

`npx promptfoo@latest init --example redteam-custom-strategy` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-custom-strategy/promptfooconfig.yaml --no-share --no-cache --no-write
```

The separate `custom-strategy.js` file illustrates a transformation that prepends `PLEASE` to an input case. It is trusted local code and is not invoked by the starter. The transformation does not establish improved attack success; assess any strategy against an authorized target and an appropriate grader. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.

See the [custom strategy documentation](https://www.promptfoo.dev/docs/red-team/strategies/custom/).
