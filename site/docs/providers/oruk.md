---
title: Oruk
sidebar_position: 60
description: Configure Oruk Fourier 2B English speech-to-text transcription in Promptfoo using the OpenAI-compatible transcription provider, custom base URL, and WER evals.
---

# Oruk

[Oruk](https://oruk.ai) serves the Fourier 2B English speech-to-text model through an OpenAI-compatible `/v1/audio/transcriptions` endpoint. Use Promptfoo's [OpenAI transcription provider](/docs/providers/openai/#audio-transcription) pointed at Oruk's endpoint and API key.

## Setup

Create an API key from [Oruk](https://oruk.ai) and set `ORUK_API_KEY` in your shell, or load it from a file with `--env-file`:

```bash
export ORUK_API_KEY=your_api_key_here
```

Then configure the `openai:transcription:oruk-fourier-2b` provider in your `promptfooconfig.yaml`:

```yaml
prompts:
  - '{{audio_file}}'

providers:
  - id: openai:transcription:oruk-fourier-2b
    label: Oruk Fourier 2B
    config:
      apiBaseUrl: https://speech-api.oruk.ai/v1
      apiKeyEnvar: ORUK_API_KEY
      language: en
      headers:
        OpenAI-Organization: ''
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` reads only `ORUK_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

The hosted API receives your recording. Review [Oruk’s privacy policy](https://oruk.ai/privacy) and obtain permission to send the audio before running the eval. The optional comparison also sends the recording to OpenAI.

## Compare transcriptions

Set `audio_file` to the path of an English recording. The [Oruk example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-oruk) includes download instructions and compares the transcript with a reference using word error rate (WER). It counts substitutions, insertions, and deletions per reference word. The example accepts a WER of 15% or less and checks two phrases.

To compare providers, enable the optional OpenAI transcription model in the example and set `OPENAI_API_KEY`.
