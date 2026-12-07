# google-video (Google Video Prompt Dry Run)

Check how a synthetic video concept is rendered into a prompt with Echo. This dry run does not generate, download, or inspect video.

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example google-video
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/google-video/promptfooconfig.yaml --no-share --no-write
```

The companion image and extension configs are also one-case Echo dry runs; they do not read an image, extend a video, or call Google. Initialization can contact npm, and Promptfoo may make separate startup or telemetry requests.

## Live generation is on hold

The former Gemini API Veo 3.1 preview routes shut down on October 22, 2026. Google recommends Gemini Omni 1.2 Flash for those native routes, but Omni uses the Interactions protocol and is not a drop-in replacement for the `google:video:` long-running-operation adapter. See [Google's native deprecations table](https://ai.google.dev/gemini-api/docs/deprecations#veo-deprecated-models).

Google's separate Vertex lifecycle lists `veo-3.1-generate-001` and `veo-3.1-fast-generate-001` as retiring May 4, 2027 or later; native shutdown dates do not establish Vertex availability in a given project or region. See [Vertex model versions](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions#veo_models).

Live generation remains on hold pending a separate transport review. Live generation, polling, downloads, vendor retention, and reruns can incur costs or retain data.
