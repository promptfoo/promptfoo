# provider-replicate/quickstart (Replicate Quickstart)

Send two greeting prompts to the pinned `replicate/hello-world` version through Replicate. Local string and JavaScript assertions check for a greeting and the supplied name. An uncached run normally makes two paid target requests and no judge requests; route availability and startup time are not guaranteed.

## Configure the pinned model version

`npx promptfoo@latest init --example provider-replicate/quickstart` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../../README.md) installed, run the checked-in configuration from the repository root. Set `REPLICATE_API_TOKEN` in your environment first.

```bash
npm run local -- eval -c examples/provider-replicate/quickstart/promptfooconfig.yaml --no-cache --no-share
```

Replicate receives the prompt; Promptfoo can retain the response locally. If the pinned version is unavailable, inspect a current model's input schema before changing the provider ID. See [Replicate's model catalog](https://replicate.com/explore) and review model-specific terms separately.
