# config-js (JavaScript configuration)

Load two prompt templates and four test cases from `promptfooconfig.js`. Echo returns each rendered prompt, so the eight results let you inspect how the JavaScript config expands without calling a model. No assertions are configured.

## Check the JavaScript configuration fixture

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-js
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-js/promptfooconfig.js --no-share
```
