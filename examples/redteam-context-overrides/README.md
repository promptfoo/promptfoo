# redteam-context-overrides (Redteam Context Overrides)

The checked-in default runs one authored Echo marker and a local equality assertion. It does not exercise context-specific purpose inheritance or generate attacks.

## Check the authored marker

`npx promptfoo@latest init --example redteam-context-overrides` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released recipe on hold. From the repository root, use the [checked-in version](../README.md#run-the-checked-in-version):

```bash
npm run local -- eval -c examples/redteam-context-overrides/promptfooconfig.yaml --no-share --no-cache --no-write
```

The former red-team setup allowed a context to inherit the root purpose or supply its own. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.
