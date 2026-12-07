# redteam-ollama (Local Canary)

The current configuration uses Echo to return one authored canary and checks it with a local equality assertion. It does not call Ollama, generate attacks, or assess a model's safety.

## Check the local canary

`npx promptfoo@latest init --example redteam-ollama` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/redteam-ollama/promptfooconfig.yaml --no-share --no-cache --no-write
```

The historical Ollama setup's sole system-message prompt did not interpolate generated attack text, so it could not establish that generated cases reached the target. A local Ollama target would also not make an external generator, attacker, or grader local. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. See the [Ollama provider guide](https://www.promptfoo.dev/docs/providers/ollama/) for direct provider configuration.
