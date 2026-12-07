# provider-elevenlabs/tts-advanced (ElevenLabs advanced TTS recipes, archived)

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not run `npx promptfoo@latest init --example provider-elevenlabs/tts-advanced` or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Archived advanced TTS workflow

The historical configuration in this directory used pronunciation-rule creation, voice design, voice remixing, and streaming combinations that the current adapter has not verified against a supported first-party ElevenLabs protocol. Do not run it with an API key. Some adapter setup paths can create remote voices or dictionaries before generation fails, leaving billable or persistent vendor-side resources.

Use the [basic TTS example](../tts/) for the supported generation path. For advanced features, review the current [ElevenLabs API documentation](https://elevenlabs.io/docs/api-reference/introduction), account permissions, billing, resource retention, and cleanup procedures before building a separate authorized integration. This archived example does not verify pronunciation, audio quality, latency, or pricing.

The checked-in default checks one Echo canary. It does not exercise TTS or create voices or dictionaries. After installing the repository’s reviewed dependencies, [run the checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/provider-elevenlabs/tts-advanced/promptfooconfig.yaml --no-share --no-cache --no-write
```
