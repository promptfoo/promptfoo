# provider-elevenlabs/tts (ElevenLabs Text-to-Speech)

Generate one short synthetic utterance with Eleven Flash v2.5 and the Rachel voice. ElevenLabs receives the text, selected voice, and synthesis settings. The local assertion checks for nonempty audio data; it does not listen to the recording, measure quality, or time the first streamed chunk. Generated audio may be retained in local results.

## Authorize speech generation

`npx promptfoo@latest init --example provider-elevenlabs/tts` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released copy on hold; do not evaluate it as this one-request starter.

After the [checkout setup](../../README.md#run-the-checked-in-version), provide a scoped `ELEVENLABS_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/provider-elevenlabs/tts/promptfooconfig.yaml --no-share --no-write
```

This makes one billable synthesis request on an uncached successful run. Consult [ElevenLabs pricing](https://elevenlabs.io/pricing) for your plan and selected model; a latency or cost assertion would run after the response and would not cap charges.
