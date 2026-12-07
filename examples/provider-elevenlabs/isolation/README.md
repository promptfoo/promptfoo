# provider-elevenlabs/isolation (ElevenLabs audio isolation)

The checked-in config uploads one owned recording to an ElevenLabs isolation route and checks locally for nonempty returned audio data. It does not measure noise reduction, speech preservation, encoding validity, or audio quality.

## Inspect the isolation fixture

Retrieve the released copy for separate inspection:

```bash
npx promptfoo@latest init --example provider-elevenlabs/isolation
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Sample provenance, HQ support, and live compatibility have not been verified. Do not evaluate the released copy as the checked-in one-recording example.

Place a recording you own at `examples/provider-elevenlabs/isolation/audio/user-owned.wav`, set `ELEVENLABS_API_KEY` privately, and review the selected ElevenLabs endpoint, upload charges, and retention. After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/provider-elevenlabs/isolation/promptfooconfig.yaml --no-share --no-cache --no-write
```

The checked-in helper resolves the audio path relative to this example directory. The selected row can upload the recording once before retries; the adapter does not report measured duration-based cost or transcode HQ/PCM variants through `outputFormat`. The flags do not disable CLI telemetry or vendor-side retention.
