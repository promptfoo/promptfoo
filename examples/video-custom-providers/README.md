# video-custom-providers (Muse Video 2 and Genie 4)

These [custom providers](https://www.promptfoo.dev/docs/providers/custom-api/) test two ways to generate video. Each config runs one prompt. The assertions check the returned paths. Inspect the media yourself to judge quality.

```sh
npx promptfoo@latest init --example video-custom-providers
cd video-custom-providers
```

**Each run can incur charges.** Set the required API key in your shell. The examples also require `ALLOW_VIDEO_CHARGES=yes`. Set a spending limit in your account. Automatic retries are disabled to avoid starting a second paid job. If a request is interrupted or times out, check the provider's dashboard before retrying. Local cancellation does not guarantee that billing stops. Generated files remain in your working directory.

## Download a Muse Video 2 clip

Set `OPENROUTER_API_KEY` and run the default config.

```sh
ALLOW_VIDEO_CHARGES=yes npx promptfoo@latest eval --no-cache
```

The provider submits a four-second 720p [OpenRouter video job](https://openrouter.ai/docs/guides/overview/multimodal/video-generation), polls every 30 seconds and downloads the first MP4. It accepts only the default OpenRouter host and the job's own URLs. It returns the filename, job ID and reported cost. Cost is omitted for bring-your-own-key requests, which may incur separate upstream charges. The ten-minute timeout stops polling. The job can continue on OpenRouter.

To recover a lost job ID, set `VIDEO_IDEMPOTENCY_KEY` to a unique value **before** the first run. If submission times out, repeat the same request with the same key and credentials within 24 hours. See OpenRouter’s [idempotency limits](https://openrouter.ai/docs/api_reference/videos#idempotent-retries-and-recovering-a-lost-job-id). A later retry can start a second paid job.

## Sample a Genie 4 session

Set `GEMINI_API_KEY` for a paid Gemini Developer API project. Only this example requires Google's experimental live Interactions SDK.

```sh
npm install --prefix . --no-save @google/genai@3.9.0
ALLOW_VIDEO_CHARGES=yes npx promptfoo@latest eval -c promptfooconfig.genie.yaml --no-cache
```

The provider connects to [Genie 4](https://aistudio.google.com/docs/genie), holds the forward key after the first frame and requests completion at frame 72. It saves those two frames as `before.jpg` and `after.jpg` in a new directory. It discards the audio and other frames. If the connection fails or completion is not acknowledged within 20 seconds of connecting, it requests cancellation. [Video tokens](https://aistudio.google.com/docs/models/genie-4) are billed while the world runs. Check Google's usage report for the actual charge.
