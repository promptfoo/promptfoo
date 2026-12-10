---
title: Fish Audio
description: Generate MP3 or WAV speech with Fish Audio S3 Pro in Promptfoo. Configure a voice, check the returned audio, and listen to recordings in the results viewer.
sidebar_position: 43
---

# Fish Audio

`fish-audio:tts:s3-pro` sends each rendered prompt as plain text to [Fish Audio's speech endpoint](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech). The provider sets the `model` header to `s3-pro` and reads the binary audio response.

## Setup

Create a [Fish Audio API key](https://fish.audio/app/api-keys/) and set `FISH_API_KEY` in your shell. S3 Pro uses [API credit](https://docs.fish.audio/developer-guide/getting-started/quickstart).

```yaml title="promptfooconfig.yaml"
prompts:
  - '{{announcement}}'

providers:
  - fish-audio:tts:s3-pro

tests:
  - vars:
      announcement: The next train to Glasgow departs at 8:15 a.m.
    assert:
      - type: javascript
        value: Boolean(context.providerResponse.audio?.data) && context.providerResponse.audio.format === 'mp3'
```

Run `npx promptfoo@latest eval` to check the audio and `npx promptfoo@latest view` to listen. The assertion checks the presence and format of the recording. To assess pronunciation, listen for the city name and departure time.

## Configuration

| Option         | Description                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------- |
| `format`       | Choose `mp3` (default) or `wav`.                                                                |
| `reference_id` | ID of a single Fish Audio voice you have permission to use. Omit this to use the default voice. |
| `apiKeyEnvar`  | Name of the environment variable containing your key. Defaults to `FISH_API_KEY`.               |
| `apiKey`       | Explicit key override. Prefer an environment variable to keep credentials out of the config.    |

The provider returns base64 audio in `audio.data`, the selected format in `audio.format`, and a character count in `output`. Promptfoo can cache default-voice audio. Use `--no-cache` to generate a fresh recording. With `reference_id` set, the provider bypasses the response cache because private voices can be account-specific. Eval results can still contain the audio.

See the [WAV example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-fish-audio) and review Fish Audio's [privacy policy](https://fish.audio/privacy/) and [terms](https://fish.audio/terms/) before sending sensitive text.
