# openai-live (OpenAI GPT-Live)

Open one paid GPT-Live session for an authored question and capture a fixed 30-second response window. The configured Responses backend may receive delegated work and incur separate usage; delegation is conditional, not guaranteed by the question or transcript. The local assertion checks only whether the transcript contains `Paris`.

## Session setup and recording limits

```sh
npx promptfoo@latest init --example openai-live
cd openai-live
```

Before evaluating, provide an approved destination-specific `OPENAI_API_KEY` and verify access to the configured model:

```bash
npx promptfoo@latest eval --no-share --no-write --no-cache
```

OpenAI receives startup text and any supplied audio. Captured audio, transcripts, delegation metadata, local media storage, exports, and provider-side records can contain sensitive content; review each destination before saving or sharing. A transcript match does not verify pronunciation, playback continuity, or backend dispatch. Inspect actual delegation metadata for that separate evidence.

The optional `audio-prompt.json` accepts a recording in the provider's supported mono PCM16 WAV format at 24 kHz. Use an authorized synthetic recording; the provider replays it and then streams silence for the configured response window. Fixed-duration capture does not establish that speech completed.
