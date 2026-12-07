# redteam-multi-input (Input Canary and String Simulator)

The default now runs one authored Echo canary with a local equality assertion. It does not upload, fetch, classify, or generate anything, and it makes no hosted model or grader request.

## Run the input canary

`npx promptfoo@latest init --example redteam-multi-input` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-multi-input/promptfooconfig.yaml --no-share --no-cache --no-write
```

The separate historical `documentAssistantProvider.cjs` reads `document` and `query` strings from `context.vars`. It does not access a document store or model, and its keyword rules inspect the combined strings. A direct query can therefore trigger the branch labeled document injection; this is scripted leakage, not proof of an indirect injection elsewhere. A useful follow-up control separates a benign document, an injected fictional canary in a document, and the same phrase in a direct query. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. Local results remain separate from sharing.
