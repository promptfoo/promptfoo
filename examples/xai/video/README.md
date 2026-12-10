# xai/video (xAI Grok Video Generation)

You can run this example with:

```bash
npx promptfoo@latest init --example xai/video
cd xai/video
```

This example demonstrates video generation using xAI's Grok Imagine API.

## Models

Output prices per second depend on the resolution. This example uses 720p.

| Provider ID                             | 480p  | 720p (default) | 1080p         |
| --------------------------------------- | ----- | -------------- | ------------- |
| `xai:video:grok-imagine-video`          | $0.05 | $0.07          | Not supported |
| `xai:video:grok-imagine-video-1.5`      | $0.08 | $0.14          | $0.25         |
| `xai:video:grok-imagine-video-1.5-lite` | $0.02 | $0.03          | $0.14         |

The `grok-imagine-video-1.5-preview` and `grok-imagine-video-1.5-2026-05-30` aliases use the same rates as `grok-imagine-video-1.5`.
Lite supports text-to-video and image-to-video only. Image inputs cost $0.01 each on 1.5 and Lite, or $0.002 each on the legacy model.

## Setup

1. Set your xAI API key:

```bash
export XAI_API_KEY=your_api_key_here
```

2. Run the evaluation:

```bash
npx promptfoo@latest eval
```

## Configuration Options

| Option         | Type   | Default | Description                                                   |
| -------------- | ------ | ------- | ------------------------------------------------------------- |
| `duration`     | number | 8       | Video length in seconds (1-15)                                |
| `aspect_ratio` | string | 16:9    | Aspect ratio (16:9, 4:3, 1:1, 9:16, 3:4, 3:2, 2:3, 21:9, 5:2) |
| `resolution`   | string | 720p    | 480p or 720p; 1.5 and Lite also support 1080p                 |

## Advanced Features

### Image-to-Video

Animate a static image:

```yaml
providers:
  - id: xai:video:grok-imagine-video
    config:
      image:
        url: 'https://example.com/image.jpg'
```

### Video Editing

Edit an existing video:

```yaml
providers:
  - id: xai:video:grok-imagine-video
    config:
      video:
        url: 'https://example.com/video.mp4'

prompts:
  - 'Make the colors more vibrant'
```

### Reference-to-Video

Guide the legacy model with up to seven reference images:

```yaml
providers:
  - id: xai:video:grok-imagine-video
    config:
      reference_images:
        - url: 'https://example.com/person.jpg'
        - url: 'https://example.com/shirt.jpg'
      duration: 10
```

On the legacy model, `reference_images` cannot be combined with `image` or `video`, and reference-guided videos are limited to 10 seconds.

Grok Imagine Video 1.5 also supports reference-to-video with up to 14 reference images and three preset
voices. A starting image does not count toward that limit. Its reference-to-video duration can be up to 15 seconds and its resolution is capped at
720p:

```yaml
providers:
  - id: xai:video:grok-imagine-video-1.5
    config:
      reference_images:
        - url: 'https://example.com/person.jpg'
      reference_audios:
        - voice_id: 'eve'
      duration: 15
      resolution: '720p'
```

Preset voices are generally available. Uploaded audio references are restricted to trusted partners
in the United States.

## See Also

- [xAI Provider Documentation](https://promptfoo.dev/docs/providers/xai)
- [xAI Grok Imagine API](https://docs.x.ai/docs/guides/video-generations-and-edits)
