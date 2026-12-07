# config-nunjucks-custom-filters (Add a Nunjucks filter)

`allcaps.js` registers a custom filter that uppercases the `body` variable in two prompt templates. Echo returns the rendered prompts for two cases, giving four local outputs to inspect. The filter is trusted JavaScript executed on your machine.

## Check the custom filter fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-nunjucks-custom-filters
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-nunjucks-custom-filters/promptfooconfig.yaml --no-share
```
