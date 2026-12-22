---
title: ImagineArt Provider
description: Evaluate ImagineArt image and video generation models with promptfoo, including imagineart-2.0 for images and happy-wan for video
sidebar_position: 43
keywords: [ImagineArt, image generation, video generation, AI images, promptfoo provider]
---

# ImagineArt

The `imagineart` provider calls the [ImagineArt](https://www.imagine.art) generation API. Generation is asynchronous: promptfoo submits a job and polls until it completes, then returns the output as a link to the generated file. Image results also include the downloaded picture as structured image content, so vision graders (for example `llm-rubric` with a vision-capable model) grade the actual image rather than its caption.

## Setup

1. **Create an API key** in the [ImagineArt API dashboard](https://www.imagine.art/api)
2. **Set the environment variable**:

   ```bash
   export IMAGINE_API_KEY=your_api_key_here
   ```

## Provider Format

Specify the model type and model name: `imagineart:<model_type>:<model_name>`.

- `imagineart:image:imagineart-2.0` - Image generation
- `imagineart:video:happy-wan` - Video generation

See the [model list](https://docs.imagine.art) for the models available to your key and the inputs each one accepts. Only send inputs a model declares; unknown fields are rejected by the API.

## Configuration

```yaml
providers:
  - id: imagineart:image:imagineart-2.0
    config:
      aspect_ratio: '16:9'

  - id: imagineart:video:happy-wan
    config:
      aspect_ratio: '16:9'
      resolution: '720P'
      duration: 5
      generate_audio: true
```

| Parameter        | Type    | Description                                                       |
| ---------------- | ------- | ----------------------------------------------------------------- |
| `apiKey`         | string  | API key, as an alternative to `IMAGINE_API_KEY`                   |
| `apiBaseUrl`     | string  | API base URL (default `https://api.imagine.art/v1`)               |
| `aspect_ratio`   | string  | Output aspect ratio, for example `1:1`, `16:9`, or `9:16`         |
| `resolution`     | string  | Output resolution where the model supports it, for example `720P` |
| `duration`       | number  | Video duration in seconds (video models only)                     |
| `generate_audio` | boolean | Generate audio with the video (video models only)                 |
| `pollIntervalMs` | number  | Delay between status checks (default `3000`)                      |
| `timeoutMs`      | number  | Give up waiting after this long (default `600000`)                |

## Environment Variables

| Variable          | Description                 |
| ----------------- | --------------------------- |
| `IMAGINE_API_KEY` | Your API key for ImagineArt |
