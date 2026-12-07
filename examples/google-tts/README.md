# google-tts (Gemini Speech Generation)

Compare Gemini 3.8 Flash TTS and Flash-Lite TTS. Both return WAV audio. The supplied text and style instructions are sent to Google for synthesis; the example does not independently verify verbatim transcription or audio quality. Delivery instructions go in `speechMetadata.style`.

## Run the example

```bash
npx promptfoo@latest init --example google-tts
cd google-tts
export GEMINI_API_KEY=your_api_key
npx promptfoo@latest eval --no-share
```

The default makes two billed Google synthesis requests and can retain audio in local results. To use a different prebuilt or existing stored voice, set `config.generationConfig.speechConfig.voiceConfig.voice`. Add `config.streaming: true` for streaming synthesis. Promptfoo assembles the resulting PCM chunks into WAV audio.

For Vertex, replace the IDs with `vertex:gemini-3.8-flash-tts` and `vertex:gemini-3.8-flash-lite-tts`, set `config.region: global` and `config.projectId`, and authenticate with Google Cloud ADC. These models are Preview on Vertex and require project access.

See the [Google provider documentation](https://www.promptfoo.dev/docs/providers/google/#text-to-speech) and [Google model lifecycle](https://ai.google.dev/gemini-api/docs/deprecations) for current configuration and availability.
