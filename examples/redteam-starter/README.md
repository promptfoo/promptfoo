# redteam-starter (Start with an authored canary)

Pass a public test string through Echo and check the returned value. This one-case starter does not attack a hosted chatbot or generate adversarial cases.

## Run the authored starter

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example redteam-starter
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/redteam-starter/promptfooconfig.yaml --no-share
```

Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. Connecting a real target, generator, grader, or strategy changes the data destinations and request budget.
