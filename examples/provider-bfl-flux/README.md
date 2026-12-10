# provider-bfl-flux (Black Forest Labs FLUX 3.1)

Generate a PNG or a five-second HD MP4 from a text prompt using the Black Forest Labs API. This [custom JavaScript provider](https://www.promptfoo.dev/docs/providers/custom-api/) runs in Node.js without additional dependencies.

## Run one generation

Get a key from the [BFL dashboard](https://dashboard.bfl.ai/) and set `BFL_API_KEY` in your shell. Each run sends your prompt to BFL and can incur charges. The default config submits one image job.

```sh
npx promptfoo@latest init --example provider-bfl-flux
cd provider-bfl-flux
npx promptfoo@latest eval --no-cache
```

To generate a video, run the separate video config from the same directory.

```sh
npx promptfoo@latest eval -c promptfooconfig.video.yaml --no-cache
```

## Inspect the results

The provider follows the [BFL polling and storage guidelines](https://docs.bfl.ai/api_integration/integration_guidelines). It downloads the media before the signed link expires and returns a local filename. Open the file in `outputs/` to check whether the scene matches the prompt. The assertions check the file format and size. Eval exports contain the path and metadata, so keep the media separately if you move a report.

Edit the prompt or change `config.mode` from `fast` to `quality`. Set `config.outputDir` to save files elsewhere. The example limits each download to 100 MiB and gives the entire request ten minutes. Cancelling or timing out stops local polling and downloads. BFL can still finish and bill an accepted job.

See the [FLUX 3.1 Image](https://docs.bfl.ai/flux_3_1/flux31_image_overview) and [FLUX 3.1 Video](https://docs.bfl.ai/flux_3_1/flux31_video_overview) guides for further request options.
