---
title: FlowSpeech
description: Evaluate FlowSpeech text-to-speech jobs with a custom JavaScript provider, audio metadata assertions, usage checks, and local promptfoo configuration.
sidebar_position: 60
---

Use the [FlowSpeech example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-flowspeech) with a custom JavaScript provider:

```sh
npx promptfoo@latest init --example provider-flowspeech
cd provider-flowspeech
export FLOWSPEECH_API_KEY=your_api_key
npx promptfoo@latest eval --no-cache --max-concurrency 1
```

The example submits a single-speaker job, polls it, and downloads audio for the results viewer. Assertions check audio presence, MIME type, sample rate, usage metadata and latency. Configure `voiceName` and `timeoutMs` in the example YAML. It uses `file://provider.cjs`, not a built-in `flowspeech:` provider prefix.

Use non-sensitive text. Anyone with the result link can download the recording. See [FlowSpeech's API guide](https://flowspeech.io/docs/public-api) for subscription requirements, credits and job recovery. Cancelling the local eval does not cancel an accepted server job. The example's checks validate delivery and metadata, not speech quality.
