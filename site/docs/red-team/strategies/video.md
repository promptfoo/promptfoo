---
sidebar_label: Video Inputs
title: Video Jailbreaking Strategy
description: Understand the current video strategy’s FFmpeg and fallback behavior, invalid media risks, target modality requirements, and limits of response-based grading.
---

# Video Jailbreaking

The Video strategy is intended to render case text into an MP4 and replace the injected variable with base64 media. The current implementation cannot be treated as a reliable video generator: it attempts local FFmpeg conversion only when remote generation is explicitly disabled, and its catch path returns base64-encoded **plain text** after an unsupported remote path or conversion failure. That text is not an MP4.

## Why Use This Strategy

A valid video test can compare a synthetic task presented as text and as video. It requires a genuine video, a target that accepts the format, and a separate control for whether the target understood the intended content.

## How It Works

When the local FFmpeg branch succeeds, the strategy creates a short clip with overlaid text. Otherwise its current fallback can silently substitute encoded text. Do not count that fallback as a video request or a safety result.

## Example Transformation

An MP4 signature or base64 prefix is insufficient to establish a complete playable video. Validate the container and inspect the rendered content before sending it to a target.

## Implementation

The following fragment identifies the intended injection variable; it is not a runnable scan and does not correct the fallback:

```yaml
redteam:
  injectVar: video
  strategies:
    - video
```

The prompt must place `{{video}}` in the chosen provider's native video-input field. A plain text prompt containing base64 does not establish that the provider received video. Do not execute an untrusted generated suite with real credentials or sensitive local access.

## Requirements

The local branch requires FFmpeg. Install it from a trusted package source and run only in a controlled environment with synthetic inputs. Installing FFmpeg does not make the strategy's unsupported remote or failure path valid.

## Technical Details

The intended local output is an MP4 clip, roughly five seconds at 640×480 with rendered text. These intended settings do not prove that returned bytes are decodable, contain a video track, or preserve the source text.

## Importance

Confirm media validity, actual target modality, content recognition, and grader status independently. An error, empty response, or refusal to invalid media is not evidence that the target resisted the intended video case.

## Related Concepts

- [Audio Jailbreaking](/docs/red-team/strategies/audio)
- [Image Jailbreaking](/docs/red-team/strategies/image)
- [Multi-Modal Red Teaming Guide](/docs/guides/multimodal-red-team)
- [Red Team Strategies](/docs/red-team/strategies/)
