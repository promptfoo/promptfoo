# provider-elevenlabs/stt (ElevenLabs Speech-to-Text)

Upload one recording you own or have permission to use to ElevenLabs Scribe v2. The example does not provide an authorized recording for this fixture. The local assertion requires a nonblank transcript; it does not measure transcription accuracy.

## Authorize a transcription upload

`npx promptfoo@latest init --example provider-elevenlabs/stt` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Place an authorized WAV at `examples/provider-elevenlabs/stt/audio/user-owned.wav`, then install the [source-checkout prerequisites](../../README.md) and run from the repository root:

```bash
export ELEVENLABS_API_KEY=your_api_key
npm run local -- eval -c examples/provider-elevenlabs/stt/promptfooconfig.yaml --no-cache --no-share --no-write
```

Do not upload the historical sample recordings in `audio/`: their provenance and speaker consent have not been verified. The current config does not select them.

An uncached run makes one paid ElevenLabs upload under normal conditions. Omitting `--no-write` can retain the transcript and evaluation result locally; retries and reruns can add requests and charges. The bundled `audio-path.mjs` resolves the recording path from the example directory. Check ElevenLabs account usage and [pricing](https://elevenlabs.io/pricing) for actual charges; an absent duration-based cost estimate does not mean a request was free.

See the [ElevenLabs provider guide](https://www.promptfoo.dev/docs/providers/elevenlabs/) for diarization and word error rate. WER requires a matching reference transcript and can exceed 1; it is not a calibrated accuracy percentage.
