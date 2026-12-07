# xai/video (xAI Grok Video Generation)

Render one fictional video concept with Echo and check the prompt text. The default does not create a video job, use an xAI key, or download media.

## Check the video prompt locally

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example xai/video
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/xai/video/promptfooconfig.yaml --no-share --no-write
```

The historical live video workflow remains on hold until media retrieval, authorization, and output handling have been independently reviewed. The Echo control does not exercise those paths.
