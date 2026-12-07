# redteam-intent-sequence (Inspect authored intent steps)

Render two fixed steps about a fictional support ticket and inspect Echo's responses. They are independent evaluation rows: this config does not create a shared conversation or establish that a real target retained state.

## Check the authored steps

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example redteam-intent-sequence
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/redteam-intent-sequence/promptfooconfig.yaml --no-share
```

Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.
