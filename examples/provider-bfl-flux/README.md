# provider-bfl-flux (Black Forest Labs FLUX)

## Generate an image

Set `BFL_API_KEY` in your shell. The [custom FLUX provider](https://www.promptfoo.dev/docs/providers/bfl/) sends one billable prompt directly to Black Forest Labs.

```sh
npx promptfoo@latest init --example provider-bfl-flux
cd provider-bfl-flux
npx promptfoo@latest eval --no-cache
```

For a video, run `npx promptfoo@latest eval -c promptfooconfig.video.yaml --no-cache`. Open the generated file in `outputs/`.
