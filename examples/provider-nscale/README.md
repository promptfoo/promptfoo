# provider-nscale (Nscale Inference Example)

Compare two configured Nscale text targets across four authored tasks. The default requests eight target responses on an uncached successful run and can make up to eight separate model-rubric grading calls. Nscale receives the prompts and settings; the selected grader receives the response and rubric. Local CSV/evaluation results can retain the data. Verify current model availability, pricing, and limits before running.

## Set up the authored task matrix

`npx promptfoo@latest init --example provider-nscale` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not run it as this checked-in example. Set `NSCALE_SERVICE_TOKEN`, choose an approved grader and its credential, and set `APPROVED_GRADER_ID` before running from the repository root using the [checkout setup](../README.md#run-the-checked-in-version):

```bash
npm run local -- eval -c examples/provider-nscale/promptfooconfig.yaml --grader "$APPROVED_GRADER_ID" --no-cache --no-share --no-write
```

The image-named configuration is now one authored Echo canary. It makes no image-generation request and does not assess image quality. Its former comparison could fan out to 48 predictions while checking only nonblank output; that hosted workflow remains held. Review current [Nscale documentation](https://docs.nscale.com/) and model-specific prices and limits separately.
