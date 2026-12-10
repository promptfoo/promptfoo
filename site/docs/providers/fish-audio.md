---
title: Fish Audio
description: Generate MP3 or WAV speech with Fish Audio in promptfoo. Choose a voice, check the returned audio, listen in the results viewer, or export inline audio.
sidebar_position: 43
---

# Fish Audio

`fish-audio:tts:s3-pro` sends the rendered prompt to [Fish Audio's text-to-speech API](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech). Set `FISH_API_KEY` to your [API key](https://fish.audio/app/api-keys/). Synthesis uses API credit.

The [WAV example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-fish-audio) shows how to generate and check a flight announcement with this provider.

To export the base64 audio in `response.audio.data` without saving the eval to the local database, run the following command.

```sh
PROMPTFOO_INLINE_MEDIA=true npx promptfoo@latest eval --no-write -o results.json
```

## Configuration

- `format` selects `mp3` (default) or `wav`.
- `reference_id` selects a single Fish Audio voice you have permission to use. Omit it for the default voice.
- `apiKeyEnvar` selects a different environment variable for authentication.

Promptfoo caches default-voice recordings unless you use `--no-cache`. Named voices can be private to an account, so requests with `reference_id` bypass the cache. Eval results can still contain audio.
