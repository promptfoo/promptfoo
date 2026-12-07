# vertex-live (Vertex Live API)

Open two Vertex Live sessions for authored questions and check each returned transcript locally for `Paris` or `Mars`. The config selects `gemini-3.8-live`; set `VERTEX_REGION` to a supported location and verify model availability and project access before attempting a paid run. No model judge is configured.

## Inspect the release and run the checkout

```bash
npx promptfoo@latest init --example vertex-live
```

The command retrieves the installed CLI version's tagged example, with a fallback to `main`; inspect it separately. For the checked-in version, complete the [checkout setup](../README.md#run-the-checked-in-version), use approved Google Cloud Application Default Credentials and a project authorized for Vertex AI. Google receives the questions and generated audio/transcripts through the selected project and Region. After confirming access:

```bash
npm run local -- eval -c examples/vertex-live/promptfooconfig.yaml -j 1 --no-share --no-cache --no-write
```

The local `icontains` assertions inspect `output.text`; they do not verify pronunciation or audio quality. Audio, transcript, usage metadata, media storage, caches, and provider retention need separate handling. Forcing `--no-cache` can create additional billed sessions. Gemini API keys are not a replacement for Vertex OAuth credentials.
