# provider-fish-audio (Fish Audio text to speech)

## Check a flight announcement

Set `FISH_API_KEY` to your [Fish Audio API key](https://fish.audio/app/api-keys/). Generating speech uses API credit.

```sh
npx promptfoo@latest init --example provider-fish-audio
cd provider-fish-audio
npx promptfoo@latest eval
npx promptfoo@latest view
```

The eval checks for WAV audio. Listen for the flight number, gate, and departure time in the results viewer.
