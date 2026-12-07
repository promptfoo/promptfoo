# azure-mai (Microsoft MAI Models on Azure Foundry)

Generate two authored images through a configured Azure Foundry MAI image deployment. The default uses local checks for a media reference or data URL; it does not judge the picture's contents. A separate vision-judge config generates two images and can send each image and rubric to an OpenAI vision judge, adding two paid grading requests.

## Check the MAI deployment

```bash
npx promptfoo@latest init --example azure-mai
cd azure-mai
```

Verify that your subscription, region, resource, model version, and deployment support the requested image route. Set `AZURE_API_HOST` to your verified Foundry resource and provide its destination-specific key or supported identity through an approved mechanism. Do not use an illustrative host with a real key. Check current pricing rather than relying on a fixed per-image estimate.

```bash
npx promptfoo@latest eval --no-share --no-write
```

The optional `promptfooconfig.vision-judge.yaml` selects `openai:chat:gpt-5.4-mini`; verify its current availability and authorize OpenAI to receive the generated images before running it. It requires inline media for the judge template. Generated image bytes can remain in local media stores, exports, caches, or provider records even when Cloud sharing is disabled. The commented MAI chat example is not exercised by the default; check current Azure availability before enabling it.
