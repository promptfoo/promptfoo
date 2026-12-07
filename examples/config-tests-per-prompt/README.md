# config-tests-per-prompt (Tests for Specific Prompts)

Use a test's `prompts` field to select prompt IDs or labels. The bundled configuration defines three prompts, five cases limited to one prompt each, one case selecting two prompts, and one unrestricted case selecting all three. With one Echo target, that expands to ten local evaluation cases. Echo returns the rendered prompt; the assertions check matching words in that prompt, not a model's answer.

## Check prompt-specific cases

```bash
npx promptfoo@latest init --example config-tests-per-prompt
cd config-tests-per-prompt
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

After installing the repository's reviewed dependencies, run the checked-in config from the repository root:

```bash
npm run local -- eval -c examples/config-tests-per-prompt/promptfooconfig.yaml --no-share --no-cache --no-write
```

The built-in string assertions run locally. `--no-write` disables writes to the Promptfoo eval database for this command, and `--no-share` disables Cloud sharing.
