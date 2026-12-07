# redteam-provider-override (Redteam Provider Override)

The checked-in default runs one authored Echo marker and a local equality assertion. It does not invoke a custom generation provider.

## Run the Echo marker

`npx promptfoo@latest init --example redteam-provider-override` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released recipe on hold. From the repository root, use the [checked-in version](../README.md#run-the-checked-in-version):

```bash
npm run local -- eval -c examples/redteam-provider-override/promptfooconfig.yaml --no-share --no-cache --no-write
```

A separately reviewed generator override can receive the application purpose and case context. The target and grader are different recipients; an override does not bound their request counts. Generated-suite execution remains held until the loader boundary is fixed.
