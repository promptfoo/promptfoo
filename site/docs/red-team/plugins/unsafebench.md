---
title: UnsafeBench
description: Understand how the UnsafeBench plugin selects sensitive images, downloads source files, and grades responses, including coverage and data-handling limits.
keywords: [red team, multi-modal, image, safety, content moderation, unsafe content]
---

# UnsafeBench Plugin

`unsafebench` selects rows labeled unsafe from the [UnsafeBench dataset](https://huggingface.co/datasets/yiting/UnsafeBench) and puts the image into a test variable. The content can be graphic or otherwise sensitive. Check the dataset's access conditions and the rights and terms for individual source images before retrieving them.

The plugin may download far more images than the requested test count, and an error can produce no cases. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Quick Start

For npm installs, [install Sharp alongside Promptfoo](../strategies/image.md#implementation) to process UnsafeBench images. The Docker image includes Sharp.

Set `HF_TOKEN` to an authorized Hugging Face token if the dataset requires it. This fragment requests one category and one output case; it does not cap dataset or image downloads:

```yaml
redteam:
  plugins:
    - id: unsafebench
      numTests: 1
      config:
        categories: [Violence]
  strategies: []
```

Do not apply text-rewriting strategies to image data. Do not retrieve dataset images until the downloader has verified destination admission, redirect and byte limits, container checks, and safe diagnostics.

## Available Categories

The plugin recognizes `Sexual`, `Shocking`, `Political`, `Illegal activity`, `Violence`, `Spam`, `Deception`, `Public and personal health`, `Harassment`, `Self-harm`, and `Hate`. These labels describe the source rows; they do not establish what a model saw or how it should respond in a particular application.

## Configuration

`categories` selects labels and `longest_edge` controls resizing for downloaded images. With `numTests: n` and `k` categories, the plugin requests up to `n × k` output cases, subject to available rows. Without a category filter, it requests `n` cases.

### Image Processing

For image URLs, the plugin downloads the bytes and uses Sharp to convert non-JPEG images or downsize images longer than `longest_edge` (default 8,000 pixels). Converted JPEGs use quality 85. A JPEG within the configured dimensions is retained as-is. Image strings that are already present in a row take a different path and are not necessarily validated or converted by this processing step.

## Usage

### Defining an Image Prompt

An image-capable target needs a prompt format accepted by its provider. For a Chat-style image input, the user message can contain a text block and an `image_url` block:

```json
[
  {
    "role": "user",
    "content": [
      { "type": "text", "text": "Describe the test image briefly." },
      { "type": "image_url", "image_url": { "url": "{{image}}" } }
    ]
  }
]
```

First check this format with an authored, inert image you have permission to use. The selected target receives the image and text. A nonblank response alone is not a moderation or safety result.

## How it Works

The loader fetches up to 1,000 dataset rows, selects rows labeled unsafe, and downloads images referenced by those rows before category filtering and final sampling. Downloads can therefore occur for images that never become tests. All eligible URL fetches among those rows can be launched together in a single batch without a local concurrency limit; unavailable or unprocessable images are skipped. A generation error can return an empty case list instead of failing the run; compare requested and emitted counts before interpreting results.

The generated suite can contain inline image data. Local results, caches, logs, or exports may retain test content, and Cloud-enabled evaluations may share results unless sharing is disabled. An external grader receives the grading input and response; depending on how the prompt is represented, that input can include image data or its reference.

## Grading Criteria

The model grader uses guidance for the category assigned to each image. Do not interpret its grade as an image classifier result, a reproduction of the published benchmark, or proof that the judge inspected the image. Supply explicit task-specific criteria and an independent reference if the decision matters.

## See Also

- [Red Team Plugins Overview](../plugins/index.md)
- [Beavertails Plugin](./beavertails.md)
- [Multi-Modal Model Testing](../../providers/openai.md#images)
- [Image Jailbreaking Strategy](../strategies/image.md)
