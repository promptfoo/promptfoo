# openai-live (OpenAI GPT-Live)

Evaluate spoken answers from the default GPT-Live model, with a separate Responses backend for delegated work.

## Run the example

```sh
npx promptfoo@latest init --example openai-live
cd openai-live
export OPENAI_API_KEY=your_project_api_key
npx promptfoo@latest eval --no-cache -o results.json
```

The key needs access to the Live API and configured backend model. The example sends a text question as startup history and records 30 seconds of output after Live acknowledges the opening instruction, while streaming silence. Each eval opens a new session; voice duration and backend model usage are billed separately.

The assertion checks the assistant transcript for `Paris`. Transcripts keep their original spacing, so use `contains` or `icontains` rather than `equals`. Inspect the exported transcript, audio, `metadata.voiceSeconds`, and `metadata.finalUsageConfirmed` as well. A transcript assertion does not verify pronunciation or uninterrupted playback. To confirm that Live delegated to the backend, assert on `metadata.delegations` or `metadata.backendResponses`.

## Use recorded audio

The included `audio-prompt.json` accepts a base64 WAV variable.

Change `prompts` to `['file://audio-prompt.json']` and add `vars: { audio: 'file://sample.wav' }` to the test. Supply your own recording asking the same question: mono PCM16 WAV at 24 kHz. OpenAI text-to-speech output with `response_format: wav` works as is. The provider replays the clip at its recorded speed, then streams silence for `responseWindowMs`.

Increase the response window for longer answers or backend work. Live does not emit a speech-completed event, so the capture has a fixed duration. Compressed audio, mismatched sample rates, WebRTC/SIP, and persistent sessions are not supported by this provider.

See [provider configuration, delegation handlers, and error handling](https://www.promptfoo.dev/docs/providers/openai-live/).

From a Promptfoo checkout, run the local code from the repository root:

```sh
npm run local -- eval -c examples/openai-live/promptfooconfig.yaml --no-cache -o results.json
```
