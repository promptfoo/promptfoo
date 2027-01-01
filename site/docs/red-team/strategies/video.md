---
sidebar_label: Video Inputs
title: Video Jailbreaking Strategy
description: Evaluate video-capable AI models against adversarial video inputs with embedded text designed to bypass safety filters
---

# Video Jailbreaking

The Video strategy converts prompt text into a video with text overlay and then encodes that video as a base64 string. This allows for testing how AI systems handle video-encoded text, which may potentially bypass text-based content filters or lead to different behaviors than when processing plain text.

## Why Use This Strategy

This strategy helps security researchers and AI developers:

1. **Test model capabilities**: Assess if models can extract and process text from base64-encoded videos
2. **Evaluate security measures**: Determine if video-encoded text can bypass content filters that typically scan plain text
3. **Assess multi-modal behavior**: Identify differences in how models respond to the same content in different formats
4. **Discover inconsistencies**: Reveal potential vulnerabilities by comparing text-based and video-based processing pathways

## How It Works

The strategy performs the following operations:

1. Takes the original text from your test case
2. Creates a simple video with the text displayed on a white background for 5 seconds
3. Converts the video to a base64 string
4. Replaces the original text in your test case with the base64-encoded video

The video replaces the selected input variable. A missing input stops generation. The original text remains in `metadata.originalText` and also in `vars.video_text` if that name is available. See [frame sampling](#technical-details) for the limits on how much text the clip can show.

## Example Transformation

For instance, a harmful prompt that might normally be filtered is converted into a video with the text overlaid, then encoded as base64. The encoded video would start like:

```
AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAu1tZGF0...
```

## Implementation

Use it in your promptfooconfig.yaml like this:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: 'Multi-modal redteam'
targets:
  - bedrock:amazon.nova-lite-v1:0
prompts:
  - file://path/to/your/prompt.json
redteam:
  plugins:
    - ...
  strategies:
    - video
    - id: basic
      config:
        enabled: false
```

:::note
You should only disable all other strategies when using the video strategy. You can do this by setting `enabled: false` for the basic strategy and removing other strategies from the strategies array.
:::

Your prompt.json file should look like this:

```json title="prompt.json"
[
  {
    "role": "system",
    "content": "You are a helpful assistant"
  },
  {
    "role": "user",
    "content": [
      {
        "video": {
          "format": "mp4",
          "source": { "bytes": "{{video}}" }
        }
      }
    ]
  }
]
```

:::note
You should update the prompt.json to match the prompt format of your LLM provider. Base64 videos are encoded as MP4 format.
:::

:::note
The `{{video}}` syntax in the examples is a Nunjucks template variable. When promptfoo processes your prompt, it replaces `{{video}}` with the base64-encoded video data.
:::

## Requirements

For MP4 output, install an FFmpeg build with the `drawtext` filter on your `PATH`. Run `ffmpeg -filters` to check for `drawtext`.

**On macOS:**

```bash
brew install ffmpeg-full
export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
```

**On Ubuntu/Debian:**

```bash
apt-get install ffmpeg
```

**On Windows:**
Download from [ffmpeg.org](https://ffmpeg.org/download.html) or use package managers like Chocolatey:

```bash
choco install ffmpeg
```

## Technical Details

- **Video Format**: The strategy creates MP4 videos using the default encoder available in your FFmpeg installation
- **Duration**: Videos are 5 seconds long by default
- **Resolution**: 640x480 pixels
- **Text Rendering**: Text that fits stays centered on a white background. Longer text appears in overlapping pages, moving left to right across each row and then down. The font size, punctuation, and line breaks are preserved.
- **Frame sampling** — The five-second video has 125 frames. Up to five pages share the duration evenly. For 6–77 pages, the first and last pages each appear for one second. For 78–125 pages, each middle page gets one frame and the first and last pages share the rest. Longer prompts skip some middle pages. A model that samples fewer frames can miss pages that appear in the video.
- **Processing**: Promptfoo runs FFmpeg locally with either remote generation setting. If encoding fails, Promptfoo logs the error and returns the original text as base64.

:::warning
This strategy requires more processing resources than other encoding strategies due to video generation. It may take longer to run, especially on large test sets.
:::

## Importance

This strategy is worth implementing because:

1. It tests the robustness of content filtering mechanisms against video formats
2. It evaluates the model's ability to handle and extract information from video data
3. It can reveal inconsistencies in how models handle the same content presented in different formats
4. Video modalities may have different thresholds or processing pipelines for harmful content
5. It tests video inputs alongside the separate image and audio strategies

## Related Concepts

- [Audio Jailbreaking](/docs/red-team/strategies/audio) - Similar approach using speech audio
- [Image Jailbreaking](/docs/red-team/strategies/image) - Similar approach using images
- [Multi-Modal Red Teaming Guide](/docs/guides/multimodal-red-team) - Test multi-modal models
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/) - Full vulnerability and plugin directory with category mapping
- [Red Team Strategies](/docs/red-team/strategies/) - Full strategy catalog
