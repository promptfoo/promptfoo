# config-node-module-package (Load a provider from a Node package)

Resolve `Provider` from the bundled `testpackage` package in `node_modules/`. It returns `Echo: ` followed by the rendered prompt; it does not call an external service.

## Run the local package fixture

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-node-module-package
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-node-module-package/promptfooconfig.yaml --no-share
```

The single case records the returned text. Inspect `node_modules/testpackage/main.js` for the provider implementation.
