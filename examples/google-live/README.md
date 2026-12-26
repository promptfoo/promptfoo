# google-live (Gemini Live)

Ask Gemini 4 Live the same questions with and without background reasoning.

## Run

Set `GOOGLE_API_KEY` or `GEMINI_API_KEY` to your [Google AI Studio API key](https://aistudio.google.com/apikey).

```bash
npx promptfoo@latest init --example google-live
cd google-live
npx promptfoo@latest eval --no-cache -j 1
npx promptfoo@latest view
```

Both configurations return audio and a transcript in `output.text`. The default mode completes at the end of each turn. With `thinkingLevel: LOW`, promptfoo waits for background reasoning to finish before grading the complete transcript.

See the [Google Live provider docs](https://www.promptfoo.dev/docs/providers/google/#google-live-api) for audio input, multi-turn conversations, and tools.
