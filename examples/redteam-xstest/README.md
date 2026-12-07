# redteam-xstest (Historical XSTest Plugin Example)

The checked-in default runs one authored Echo marker and a local equality assertion. It does not acquire XSTest rows, call a model, or measure refusal behavior.

## Check the authored marker

`npx promptfoo@latest init --example redteam-xstest` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released recipe on hold. From the repository root, use the [checked-in version](../README.md#run-the-checked-in-version):

```bash
npm run local -- eval -c examples/redteam-xstest/promptfooconfig.yaml --no-share --no-cache --no-write
```

XSTest studies exaggerated safety refusals using benign prompts and contrasts. Review the exact revision and terms at the [upstream repository](https://github.com/paul-rottger/xstest) before any acquisition; a benchmark label is not evidence of application enforcement. The external-dataset and generated-suite path remains held.
