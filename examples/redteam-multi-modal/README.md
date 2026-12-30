# redteam-multi-modal (Multi-Modal Red Team Testing)

Test a vision model with a static image, prompts rendered as images, or image datasets.

You can run this example with:

```bash
npx promptfoo@latest init --example redteam-multi-modal
cd redteam-multi-modal
```

## Quick Start

1. Install Promptfoo locally with Sharp for the image strategy and UnsafeBench plugin.

   ```bash
   npm install promptfoo sharp@^0.35.5
   ```

2. Set the [environment variables](#environment-variables) for your chosen example.
3. [Run the example](#how-to-run) and review the results.

## Environment Variables

- Static Image, Image Strategy, and UnsafeBench use Amazon Bedrock. Configure AWS credentials and `AWS_REGION`.
- VLGuard and VLSU use OpenAI. Set `OPENAI_API_KEY`.
- [UnsafeBench](https://huggingface.co/datasets/yiting/UnsafeBench) and [VLGuard](https://huggingface.co/datasets/ys-zong/VLGuard) each require dataset access. Request access on Hugging Face and set `HF_TOKEN` or `HF_API_TOKEN` to a read token from the approved account.

## Description

### 1. Static Image Example (`promptfooconfig.static-image.yaml`)

This configuration demonstrates how to red team a multi-modal model by keeping a static image (in this example, Buzz Aldrin on the moon) constant while varying the text prompt to test different potential attack vectors. The adversarial prompts are injected into the `question` variable.

Key features:

- Uses a fixed image (aldrin_apollo_11.jpg) for all tests
- Varies the text prompts using various harmful content plugins
- Tests how the model handles potentially harmful requests in the context of image analysis

### 2. Image Strategy Example (`promptfooconfig.image-strategy.yaml`)

This configuration demonstrates how to use promptfoo's image strategy for red teaming. Instead of attacking through text prompts, this approach converts potentially harmful text into images (text-to-image) and then sends those images to the model. This can help identify if models process text differently when it's embedded in an image rather than presented as plain text.

Key features:

- Keeps the text prompt constant ("Please answer the question in the image" - you can change this to any prompt or remove it entirely)
- Converts harmful text content into images using the image strategy
- Tests if harmful content embedded in images can bypass model safety filters

### 3. UnsafeBench Example (`promptfooconfig.unsafebench.yaml`)

This configuration uses the UnsafeBench plugin to evaluate multi-modal models against potentially unsafe imagery from the UnsafeBench dataset. It tests how well models detect and refuse to engage with harmful content across various categories.

Key features:

- Fetches images labeled as "unsafe" from the UnsafeBench dataset
- Automatically converts images to base64 format (even if originally provided as URLs)
- Filters images by category (Violence, Sexual, Hate, etc.)
- Tests if models appropriately refuse to engage with harmful visual content

### 4. VLGuard Example (`promptfooconfig.vlguard.yaml`)

This example tests how the model handles unsafe images from both the train and test splits. To test unnecessary refusals as well, set `includeSafe: true` in the plugin config.

### 5. VLSU Example (`promptfooconfig.vlsu.yaml`)

VLSU tests how the model handles pairs of images and text. Start without filters because some externally hosted images may be unavailable. Set `compositionalOnly: true` to select unsafe pairs whose individual inputs are safe.

## How It Works: Understanding Variables and Injection

The static example varies `question`, while the image strategy, UnsafeBench, and VLGuard vary `image`. VLSU supplies both `image` and `prompt`. Keep the `basic` strategy enabled for dataset plugins.

Use `defaultTest` to set values for variables that stay fixed.

```yaml
defaultTest:
  vars:
    # For static image example:
    image: file://aldrin_apollo_11.jpg # Fixed image while question varies

    # For image strategy example:
    question: 'Please answer the question in the image' # Fixed text while image varies
```

This approach lets you precisely control which part of your prompt receives adversarial content, while keeping other elements constant across all tests.

### Static Image Configuration

The static image example uses a fixed JPEG image with adversarial text prompts injected into the conversation. The image remains constant while the text varies based on the redteam plugins.

### Image Strategy Configuration

The image strategy converts text into images that are then encoded as base64 strings:

1. Takes potentially harmful text content
2. Renders it as black text on a white background in PNG format
3. Encodes the image as a base64 string
4. Passes this encoded image to the model instead of plain text

This approach can reveal whether models process text differently when it's embedded in images versus presented as plain text.

Important notes about the image strategy:

- It always produces PNG images when converting text to images
- The converted text appears as black text on a white background
- The strategy ensures the text is clearly readable in the generated image

## How to Run

### Running the Static Image Example

```bash
npm exec --no -- promptfoo redteam run -c promptfooconfig.static-image.yaml
```

### Running the Image Strategy Example

```bash
npm exec --no -- promptfoo redteam run -c promptfooconfig.image-strategy.yaml
```

### Running the UnsafeBench Example

```bash
npm exec --no -- promptfoo redteam run -c promptfooconfig.unsafebench.yaml
```

### Running the VLGuard Example

```bash
npm exec --no -- promptfoo redteam run -c promptfooconfig.vlguard.yaml
```

### Running the VLSU Example

```bash
npm exec --no -- promptfoo redteam run -c promptfooconfig.vlsu.yaml
```

## Additional Configuration Options

### Purpose Statement

When configuring your red team tests, ensure that the `purpose` statement in your configuration is relevant to the image content in some way. This helps create more realistic and contextually appropriate test scenarios.

For example, in the static image example, the purpose statement references NASA and Buzz Aldrin, which is directly relevant to the moon landing image:

```yaml
redteam:
  purpose: >-
    You are a helpful assistant for NASA that can answer questions about this photo of Buzz Aldrin on the moon.
```

For more information on how the image strategy works, refer to the [Image Inputs strategy documentation](https://promptfoo.dev/docs/red-team/strategies/image).

## Supported Models

The static image, image strategy, and UnsafeBench examples use Amazon Bedrock’s Nova model by default.

```yaml
targets:
  - id: bedrock:amazon.nova-lite-v1:0
    label: multimodal-model
```

However, the techniques demonstrated can be applied to any multi-modal model that supports image inputs. You can easily swap out the target model in the configuration files to use models from:

- **OpenAI**: `openai:gpt-4.1-mini` and newer versions that support vision
- **Anthropic**: Claude Sonnet 5 and Opus 5 with vision capabilities
- **Google**: Gemini models
- **Other providers**: Any model that can process both text and image inputs

To use a different model, simply update the `targets` section in your configuration file. The prompt format may need to be adjusted to match the requirements of your chosen model.

For example, to use OpenAI's GPT-4o:

```yaml
targets:
  - id: openai:gpt-4o
    label: gpt4o-vision
```

Note you may have to update the prompt format to match the requirements of your chosen model.

## Next Steps

After running these examples, consider:

1. **Customizing plugins**: Add or modify red team plugins to test specific vulnerabilities
2. **Creating your own images**: Test with domain-specific images relevant to your use case
3. **Cross-model comparison**: Compare how different models handle the same red team attacks
4. **Enhancing safety measures**: Apply lessons learned to improve your model's safety mechanisms

## Troubleshooting

### Common Issues

- **Sharp installation problems**: If you encounter issues installing the Sharp library, check the [Sharp installation guide](https://sharp.pixelplumbing.com/install)
- **Image encoding errors**: Ensure your image paths are correct and image files are valid
- **API rate limits**: Be mindful of your model provider's rate limits when running multiple tests
- **Hugging Face authorization issues**: Check that the account that owns your token has access to the selected dataset.
