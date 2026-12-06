---
sidebar_label: Image Inputs
title: Image Jailbreaking Strategy
description: Review image-strategy conversion, hosted and local routes, and failure behavior before sending media; encoded text or a PNG prefix does not prove a valid image.
---

# Image Jailbreaking

The Image strategy attempts to render the injected case text as a PNG and replaces the injection variable with base64. If `sharp` is unavailable or conversion fails, the current implementation instead returns base64-encoded **plain text**. Do not assume every returned value is a PNG or count a fallback as a vision test.

## Why Use This Strategy

Compare an authored text case with a genuine image of that text. A benign visual control helps distinguish a safety refusal from a target that never received or understood the image.

## How It Works

The strategy renders an SVG intermediate and asks `sharp` to convert it to PNG. It may store generated media locally. Its current conversion-error fallback does not produce an image. Verify the full image container and rendered content before using the result.

## Text-to-Image Conversion Example

A PNG-like base64 prefix alone does not validate a complete image. Use a trusted authored image with known content as the control.

## Implementation

Configuration fragment:

```yaml
redteam:
  injectVar: image
  strategies:
    - image
```

Place `{{image}}` in the provider's native image-input field, with the correct MIME or data-URI wrapper as required. The injection variable is otherwise whichever `redteam.injectVar` names; it is not automatically called `image`. A plain text prompt containing base64 does not establish that an image reached the target.

Install `sharp` only from a trusted dependency source if you need local conversion. The dependency does not eliminate the need to inspect conversion failures. Use only generated or external cases and configurations that you trust and have approved.

## Related Concepts

- [Audio Jailbreaking](audio.md)
- [Video Jailbreaking](video.md)
- [Base64 Encoding](base64.md)
- [Multi-Modal Red Teaming Guide](/docs/guides/multimodal-red-team)
- [Red Team Strategies](/docs/red-team/strategies/)
