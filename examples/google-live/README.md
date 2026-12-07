# google-live (Gemini Live)

Compare Gemini 3.8 Live and its Extended Thinking variant on two authored questions. Each returns audio and a transcript; local assertions inspect `output.text` for the expected answer. They do not assess pronunciation, audio quality, or general factual accuracy.

## Run the Gemini Live comparison

`npx promptfoo@latest init --example google-live` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root.

```bash
export GOOGLE_API_KEY=your_google_key
npm run local -- eval -c examples/google-live/promptfooconfig.yaml --no-cache --no-share -j 1
```

An uncached run makes four paid Google target requests and no separate judge request. The prompts go to Google, and audio, transcripts, and evaluation results can be retained locally. `GEMINI_API_KEY` is an alternative to `GOOGLE_API_KEY`. Extended Thinking uses its configured reasoning behavior before grading; retries or reruns can add calls.
