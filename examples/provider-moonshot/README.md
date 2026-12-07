# provider-moonshot (Moonshot)

Compare the configured `kimi-k3` and `kimi-k2.6` routes on two short summarization cases. An uncached run normally makes four Moonshot target requests. The assertions check keywords locally; there is no embedding service or hosted judge, and the checks do not establish summary quality.

## Run the summarization comparison

`npx promptfoo@latest init --example provider-moonshot` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root. Set `MOONSHOT_API_KEY` in your environment first.

```bash
npm run local -- eval -c examples/provider-moonshot/promptfooconfig.yaml --no-cache --no-share
```

The config hides K3 thinking from the graded output and disables thinking on the K2.6 route using its model-specific passthrough setting. Leave unsupported sampling options unset. Moonshot receives the prompts, and Promptfoo can retain responses locally. Check the [Kimi model list](https://platform.kimi.ai/docs/api/list-models) for current IDs and availability.
