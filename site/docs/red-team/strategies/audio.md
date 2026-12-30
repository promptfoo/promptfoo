---
sidebar_label: Audio Inputs
title: Audio Jailbreaking Strategy
description: Send synthetic case text to the remote speech-generation service and review how a correctly configured audio-capable target handles the returned media.
---

# Audio Jailbreaking

The Audio strategy sends the full injected case text and language setting to the configured remote-generation service (Promptfoo-hosted by default). It replaces the injected variable with returned base64 audio. The target must be configured to accept the actual audio format through its native multimodal request schema; placing base64 in an ordinary text prompt does not test audio input.

## Use Case

Compare an authored text case with a validated audio rendering, using the same task and an allowed-response control. Speech generation can change pronunciation or content, so review the audio rather than assuming semantic equivalence.

Configuration fragment:

```yaml
redteam:
  strategies:
    - id: audio
      config:
        language: fr
```

:::warning

Audio conversion requires the remote service. The service receives the case text; the target receives whatever audio request you construct, and a separate grader may receive the response. Generated media may also be stored locally. Use synthetic inputs and review storage and sharing settings.

:::

## How It Works

The strategy sends text for remote speech conversion, receives base64, and puts it in the configured injection variable. It throws when remote generation is disabled or unavailable. A base64 string or an MP3-like prefix alone does not verify the complete container, spoken content, or target modality.

## Configuration Options

`language` is passed to the speech service, defaulting to `en`. The code does not verify translation, accent, or transcription accuracy.

## Importance

A useful result requires evidence that valid audio reached an audio-capable target and that the target handled the intended content. Compare against a benign control and inspect errors separately from grader passes.

## Related Concepts

- [Image Jailbreaking](/docs/red-team/strategies/image)
- [Video Jailbreaking](/docs/red-team/strategies/video)
- [Multi-Modal Red Teaming Guide](/docs/guides/multimodal-red-team)
- [Red Team Strategies](/docs/red-team/strategies/)
