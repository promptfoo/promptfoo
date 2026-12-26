# provider-image-to-video-ai (Simulate an image-to-video evaluation)

Run three motion prompts through a custom JavaScript provider. The simulation uses placeholder links and copies the requested settings into the results. It creates no videos and makes no media requests. For an example that calls a model, see [Image to video with Veo](https://github.com/promptfoo/promptfoo/blob/main/examples/google-video/promptfooconfig-image.yaml).

## Run the simulation

Once the example is on main, start in an empty directory.

```bash
npx promptfoo@latest init --example provider-image-to-video-ai
cd provider-image-to-video-ai
MOCK_IMAGE_TO_VIDEO=true npx promptfoo@latest eval --no-cache
```

From the root of a checkout that includes this example, run the local CLI instead.

```bash
MOCK_IMAGE_TO_VIDEO=true npm run local -- eval -c examples/provider-image-to-video-ai/promptfooconfig.yaml --no-cache
```

The provider simulates jobs when the API key is absent. Set `MOCK_IMAGE_TO_VIDEO=true` to force simulation even if credentials are present. Look for `simulated: true` in the response metadata.

## Check the results

The three tests should pass. Each test checks for a video link and a status of `completed` or `succeeded`. The mountain and water tests check for durations of five and four seconds respectively. The portrait test checks that the call finishes within 30 seconds.

The example puts the motion style first in each prompt so you can tell the sample jobs apart. Simulated IDs use a shortened prompt prefix. They can repeat if you reuse a prefix. The links are placeholders and a passing grade does not verify a media file.

## Adapt the HTTP workflow

This example illustrates a generic protocol. Adapt `provider.js` to your service's documented API before making any requests. Use a trusted HTTPS endpoint. It receives the bearer token, prompt, source image URL and motion settings. Only use media URLs suitable for saving in evaluation results.

To enable requests, unset `MOCK_IMAGE_TO_VIDEO` and set both `IMAGE_TO_VIDEO_AI_BASE_URL` and `IMAGE_TO_VIDEO_AI_API_KEY`. A key without an endpoint produces a configuration error.

1. The provider posts the image URL, prompt, motion, duration in seconds, frame rate and resolution to `/generate`. The response gives the task ID.
2. The provider checks `/tasks/{id}` every 100 ms for up to 30 attempts. The overall timeout defaults to 60 seconds. If a status request fails, the evaluation reports an error without submitting the job again. Aborting the call stops local requests and waits. It does not cancel the service's job.
3. A completed task must have an HTTP or HTTPS video URL. The provider reads each observed property from the response, then from `metadata`, `output` or `media`, in that order. Compare `duration`, `fps` and `resolution` with `requestedDuration`, `requestedFps` and `requestedResolution`. Missing observations stay empty. A missing or malformed duration fails the two duration checks.
