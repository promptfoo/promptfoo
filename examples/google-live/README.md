# google-live (Gemini 4 Live)

Compare the same spoken answers from Gemini 4 Live with and without background reasoning.

## Run

Set `GOOGLE_API_KEY` or `GEMINI_API_KEY` to your [Google AI Studio API key](https://aistudio.google.com/apikey), then run:

```bash
npx promptfoo@latest init --example google-live
cd google-live
npx promptfoo@latest eval --no-cache -j 1
npx promptfoo@latest view
```

Both configurations return audio and a transcript in `output.text`. The default mode completes at the end of each turn. With `thinkingLevel: LOW`, promptfoo waits for background reasoning to finish before grading the complete transcript.

See the [Google Live provider docs](https://www.promptfoo.dev/docs/providers/google/#google-live-api) for audio input, multi-turn conversations, and tools.
