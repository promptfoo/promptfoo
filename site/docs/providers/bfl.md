---
title: Black Forest Labs FLUX
description: Generate a PNG or an MP4 from a text prompt with the Black Forest Labs API and a custom JavaScript provider. Check file formats and review the outputs locally.
sidebar_position: 43
---

# Black Forest Labs FLUX

The [FLUX example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-bfl-flux) uses a [custom JavaScript provider](./custom-api.md) to call Black Forest Labs (BFL) directly. Set `BFL_API_KEY` from the [BFL dashboard](https://dashboard.bfl.ai/) and keep `flux.mjs` next to your YAML config.

The default config generates a [PNG image](https://docs.bfl.ai/flux_3_1/flux31_image_overview) in `fast` mode. For more detail, set `mode: quality` in `promptfooconfig.yaml`.

```yaml
providers:
  - id: file://flux.mjs
    config:
      model: flux-3.1-image
      mode: quality
```

Use `promptfooconfig.video.yaml` for a [five-second HD video](https://docs.bfl.ai/flux_3_1/flux31_video_overview).

The provider [polls BFL](https://docs.bfl.ai/api_integration/integration_guidelines), checks the file signature and saves the media in `outputs/` before the signed link expires. Set `config.outputDir` to save files elsewhere. Open the file to judge the scene. Eval exports contain the local path and metadata, so copy the media separately when sharing a report.

Downloads are limited to 100 MiB. Cancellation or the ten-minute timeout stops local work. BFL may still complete and bill a submitted job.
