# provider-fal (fal.ai Image Generation)

Compare two configured fal.ai image routes on seven authored prompts. The matrix can generate 14 paid images before retries or caching. It has no assertions or image judge, so it does not automatically score image quality. A fixed seed may help compare a particular model configuration but does not guarantee identical output across versions or service changes.

## Set up the image comparison

```bash
npx promptfoo@latest init --example provider-fal
cd provider-fal
```

Install compatible Promptfoo and `@fal-ai/client` packages together, provide an approved `FAL_KEY`, and verify model availability and pricing. Then run a bounded trial:

```bash
npx promptfoo@latest eval -c promptfooconfig.yaml --no-share
```

fal.ai receives each prompt. The provider returns Markdown image links; viewing or opening a result can fetch the image from its referenced media origin. Results written locally can be inspected with View; use `--no-write` if local persistence is unnecessary. A custom SDK proxy is another possible prompt or credential recipient and must be reviewed. Package installation, media-origin requests, caches, and service retention are separate from Cloud sharing.
