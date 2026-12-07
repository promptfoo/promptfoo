# eval-image-classification (Image-classification fixture)

Release retrieval is on hold: `npx promptfoo@latest init --example eval-image-classification` fetches the installed CLI version’s Git tag, then falls back to `main`; it does not copy this checkout. The reviewed 0.126.0 release selects hosted image targets and loads external Fashion-MNIST rows. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Run the image-classification fixture

The checked-in default checks one Echo equality. It does not load Fashion-MNIST images, send images to a model, or measure classification accuracy. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/eval-image-classification/promptfooconfig.yaml --no-share --no-cache --no-write
```

The historical CSV-backed workflow is on hold pending an independent review of external imports. Do not scale or regenerate that dataset into executable tests with credentials present. A reviewed image evaluation must separately establish dataset licensing and provenance, image recipients, model availability, target and grader call counts, local artifacts, and sharing controls.
