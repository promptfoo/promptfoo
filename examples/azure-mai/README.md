# azure-mai (Microsoft MAI models on Azure AI Foundry)

You can run this example with:

```bash
npx promptfoo@latest init --example azure-mai
cd azure-mai
```

Generate and grade images on a [Microsoft Foundry](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure) deployment of MAI-Image-2.6.

## Environment Variables

This example requires:

- `AZURE_API_HOST` — your Foundry resource endpoint, e.g. `your-resource.services.ai.azure.com`
- `AZURE_API_KEY` — a resource key (or authenticate with `az login` for Microsoft Entra ID)

## Quick Start

```bash
# 1. Deploy an MAI image model to a Microsoft Foundry (AIServices) resource
az cognitiveservices account deployment create \
  --name <RESOURCE> --resource-group <RG> \
  --deployment-name mai-image-2-6 \
  --model-name MAI-Image-2.6 --model-format Microsoft \
  --model-version 2026-07-31 --sku-name GlobalStandard --sku-capacity 1

# 2. Point promptfoo at the resource
export AZURE_API_HOST=<RESOURCE>.services.ai.azure.com
export AZURE_API_KEY=<key>

# 3. Run the eval (uncached runs incur charges)
promptfoo eval --no-cache

# 4. View the generated images
promptfoo view
```

## Grade the images

The default eval checks for an inline image or a stored blob reference. To check what the images depict, set `OPENAI_API_KEY` and run the vision example. Its `llm-rubric` assertions send each generated image to OpenAI for grading. Keep media inline so the grader can read large images. Both providers charge for these requests.

```bash
PROMPTFOO_INLINE_MEDIA=true promptfoo eval -c promptfooconfig.vision-judge.yaml --no-cache --no-share
```

## Transcribe audio

Set `AZURE_API_HOST` and `AZURE_API_KEY` for a [supported Azure Speech region](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=llmspeech#regions). You don't need an image deployment for this example.

```bash
promptfoo eval -c promptfooconfig.transcribe.yaml --no-cache --no-share
```

The eval sends `sample-audio.mp3` (Neil Armstrong's Moon landing quote) to Azure Speech once for each of `MAI-Transcribe-2.5` and `MAI-Transcribe-2`. Both requests incur charges. Use only trusted local paths for audio.

## Notes

Check [Azure's retirement schedule](https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirement-schedule) before provisioning. Cost estimates require a matching rate for the underlying model.
