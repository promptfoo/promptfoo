# azure-mai-transcribe (Microsoft MAI-Transcribe on Azure Speech)

You can run this example with:

```bash
npx promptfoo@latest init --example azure-mai-transcribe
cd azure-mai-transcribe
```

Compare Microsoft's MAI-Transcribe-2.5 and MAI-Transcribe-2 speech-to-text models on a short public-domain recording of Neil Armstrong's first words on the Moon. The example also shows clean transcription, keyword biasing, and word-level timestamps.

## Environment Variables

This example requires:

- `AZURE_API_HOST` — the endpoint of a Microsoft Foundry (AIServices) or Speech resource in a [region that supports MAI-Transcribe](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=llmspeech#regions), such as `your-resource.cognitiveservices.azure.com`
- `AZURE_API_KEY` — a resource key. You can authenticate with `az login` instead if your account has the Cognitive Services User role on the resource.

MAI-Transcribe models need no deployment. promptfoo selects the model on each request.

## Run the Example

```bash
export AZURE_API_HOST=your-resource.cognitiveservices.azure.com
export AZURE_API_KEY=your-key

npx promptfoo@latest eval --no-cache
npx promptfoo@latest view
```

From the promptfoo repository root, use the local build instead:

```bash
npm run local -- eval -c examples/azure-mai-transcribe/promptfooconfig.yaml --no-cache
```

## What to Look For

- **Accuracy:** all three providers should pass the `icontains` checks for "one small step" and "giant leap for mankind".
- **Style:** the `clean` provider removes filler words that the verbatim default keeps.
- **Metadata:** each result's metadata includes the audio `durationMs`, the detected `locales`, and the `servedModel` reported by Azure. The word-timestamp provider adds `phrases` with per-word offsets and durations.
- **Cost:** Azure bills per second of audio. promptfoo estimates cost at Microsoft's promotional $0.10 per audio hour through December 31, 2026, and at the $0.54 list price afterward.

## Try Your Own Audio

Change `audio_file` to a WAV, MP3, FLAC, or Ogg Opus file under two hours and 250 MB, and update the assertions. To label speakers, add `diarization: true` to a provider's config. The output then becomes lines such as `[0.04s - 8.48s] Speaker 0: ...`.

See the [Azure provider documentation](https://www.promptfoo.dev/docs/providers/azure/#speech-transcription-azuretranscription) for every option.
