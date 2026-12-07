# config-store-and-reuse-outputs (Reuse Earlier Outputs)

The three test rows use `options.storeOutputAs` to put earlier target outputs into evaluation registers, then interpolate those values into later prompts. Promptfoo reduces concurrency to one when `storeOutputAs` is present. The first row transforms the answer before using its stored value; missing, errored, or falsy output (such as an empty string, `0`, or `false`) can leave a later register unavailable.

## Store and reuse a response

```bash
npx promptfoo@latest init --example config-store-and-reuse-outputs
cd config-store-and-reuse-outputs
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

The bundled target is an historical OpenAI model ID; verify availability before a paid run. With one target, the sequence plans three model attempts, and later requests disclose earlier answers to the provider. Use a current approved target and synthetic values, inspect each intermediate output and error, and disable sharing if intended. Registers are evaluation state, not authenticated user sessions or a promise of isolation between providers or repeats.
