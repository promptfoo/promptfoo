# provider-replicate/image-generation (Replicate Image Generation)

Request one paid FLUX 1.1 Pro image from Replicate. The local assertion checks the returned delivery URL's format and hostname; it does not fetch or inspect the image.

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that older paid matrix as this version. This command retrieves the release only:

```bash
npx promptfoo@latest init --example provider-replicate/image-generation
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set REPLICATE_API_TOKEN privately before evaluating.
npm run local -- eval -c examples/provider-replicate/image-generation/promptfooconfig.yaml --no-cache --no-share
```

The command disables response caching and creates a fresh paid prediction, then may poll Replicate until it finishes. Replicate and its model service receive the prompt. The signed delivery URL and prompt can remain in evaluation results, exports, or a response cache; `--no-share` prevents automatic Cloud sharing, not local persistence or provider retention. Retries and reruns can create additional billable predictions. Check the model's current input schema, availability, price, and hosted terms on [Replicate](https://replicate.com/black-forest-labs/flux-1.1-pro).

`quick-test.yaml` requests two images with the same model. Its assertions still check URLs only. A seed is not a guarantee of reproducible output.

## Optional local download

API-created prediction files are normally removed after one hour; see [Replicate's data-retention policy](https://replicate.com/docs/topics/predictions/data-retention). To download the one generated image immediately, run:

```bash
npm run local -- eval -c examples/provider-replicate/image-generation/promptfooconfig-with-download.yaml --no-cache --no-share
```

Use the optional downloader only after reviewing its network destinations, output controls, and file limits. Keep unreviewed media retrieval on hold.
