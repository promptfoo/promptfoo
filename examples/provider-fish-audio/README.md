# provider-fish-audio (Fish Audio S3 Pro)

Generate two travel announcements with [Fish Audio's text-to-speech API](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech). The example uses the default voice and requires API credit.

Set `FISH_API_KEY` in your shell using a [Fish Audio API key](https://fish.audio/app/api-keys/), then run the example.

```sh
npx promptfoo@latest init --example provider-fish-audio
cd provider-fish-audio
npx promptfoo@latest eval
npx promptfoo@latest view
```

The assertion checks that each response contains WAV audio. Listen to the recordings to check whether the times, flight number, and gate sound right. To compare another voice you can use, set `config.reference_id` to its Fish Audio voice ID.

See the [provider documentation](https://www.promptfoo.dev/docs/providers/fish-audio/) for formats and caching.
