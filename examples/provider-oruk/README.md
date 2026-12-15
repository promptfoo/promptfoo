# provider-oruk (Oruk Fourier 2B Speech-to-Text)

Evaluate English speech-to-text transcription accuracy with Oruk's `oruk-fourier-2b` model using Promptfoo's OpenAI-compatible transcription provider.

## Usage

```bash
npx promptfoo@latest init --example provider-oruk
cd provider-oruk
curl -fL https://raw.githubusercontent.com/promptfoo/promptfoo/main/examples/openai-audio-transcription/sample-audio.mp3 -o sample-audio.mp3
```

Create an API key from [Oruk](https://oruk.ai) and set `ORUK_API_KEY` in your environment, then run:

```bash
export ORUK_API_KEY=your-key-here
npx promptfoo@latest eval
```

For your own recording, change `audio_file`, the reference transcript, and the phrase checks. Paths are relative to this example directory.

Uncomment the `openai:transcription:gpt-4o-transcribe` block in `promptfooconfig.yaml` (and set `OPENAI_API_KEY`) to benchmark Oruk Fourier 2B side by side against OpenAI transcription on the same recordings.

See the [Oruk provider guide](https://www.promptfoo.dev/docs/providers/oruk/) for configuration options and supported parameters.
