# provider-portkey (Portkey Prompt and Gateway Examples)

This directory has two explicit configurations rather than an autodiscovered `promptfooconfig.yaml`:

- `prompt_example.yaml`: Portkey receives the test variables and returns a rendered prompt; Promptfoo then sends that prompt to the separately configured OpenAI target.
- `provider_example.yaml`: Promptfoo sends the prompt to Portkey's gateway, which routes it to the configured upstream provider.

```bash
npx promptfoo@latest init --example provider-portkey
cd provider-portkey
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Each file contains one case and one target, but both currently name GPT-4.1-mini. Replace the historical model with an available, account-authorized target and review the Portkey prompt ID or gateway configuration before a paid run. Select the intended file explicitly with `-c`; plain `eval` will not select either by name. Configure credentials for each destination separately. Portkey, the upstream model provider, local evaluation storage, and optional Cloud sharing are distinct recipients or stores. `--no-share` disables the last of those for an evaluation.
