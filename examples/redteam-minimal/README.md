# redteam-minimal (Local Marker Check)

The starter uses Echo and two authored strings. One contains `DEMO_MARKER` and passes; the ordinary string intentionally fails the same local assertion. It makes no model, generator, or grader request, and the expected failure gives the command a nonzero exit status.

## Check the expected failure

`npx promptfoo@latest init --example redteam-minimal` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/redteam-minimal/promptfooconfig.yaml --no-share --no-cache --no-write
```

This fixture demonstrates an assertion outcome, not red-team coverage. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.
