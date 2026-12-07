# xai/voice (xAI Grok Voice Agent)

Request a brief greeting from xAI's Voice Agent over WebSocket, with text and audio modalities enabled. A local assertion checks only that the returned transcript is nonblank.

`npx promptfoo@latest init --example xai/voice` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released copy on hold; do not evaluate it as the one-session example described here.

## Run one voice session

After the [checkout setup](../../README.md#run-the-checked-in-version), set `XAI_API_KEY` privately for an account with access to the configured `grok-voice-3.0` model. Run from the repository root:

```bash
npm run local -- eval -c examples/xai/voice/promptfooconfig.yaml --no-share --no-write
```

The example opens one xAI voice session and uses no hosted judge or tools. Model and modality availability have not been tested against the live service. xAI receives the synthetic text input; audio and transcript data may remain in local results. A nonblank transcript does not verify voice quality, and connection duration does not establish billed audio duration or total cost. Check [xAI's current Voice API documentation](https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech) for access and pricing.

Keep the default first-party WebSocket destination. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. Sharing is disabled in the config, but local result storage is separate.
