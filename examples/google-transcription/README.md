# google-transcription (Gemini Transcribe 1)

Record a short WAV clip saying “Confirm the meeting on Tuesday.” The two evals send that clip to Google and check the day of the week. Set `GOOGLE_API_KEY` or `GEMINI_API_KEY` to your [Gemini API key](https://aistudio.google.com/apikey).

## Transcribe a recording

```sh
npx promptfoo@latest init --example google-transcription
cd google-transcription
# Save your recording here as meeting.wav
npx promptfoo@latest eval
```

The file eval sends inline audio through [Interactions](https://aistudio.google.com/docs/transcribe) and requests word timestamps. Look in `metadata.annotations` for the timing data.

## Stream the same recording

To test the same clip over [Live](https://aistudio.google.com/docs/live-api/live-transcribe), convert it to base64-encoded 8 kHz mono PCM with FFmpeg and OpenSSL.

```sh
ffmpeg -loglevel error -i meeting.wav -ac 1 -ar 8000 -f s16le - | openssl base64 -A > meeting.txt
npx promptfoo@latest eval -c promptfooconfig.live.yaml
```

The Live assertion grades `output.text` after the final transcript arrives. To test a different recording, change the expected word in both configs.
