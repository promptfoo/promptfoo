# config-transform-file (Transform output with a file)

Load `transform.js` as a test-level output transform. Echo returns the rendered prompt, the transform uppercases it, and a local equality assertion checks the result. The transform runs trusted JavaScript on your machine.

## Run the transform fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-transform-file
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-transform-file/promptfooconfig.yaml --no-share
```

The config also shows the commented Python function reference `file://transform.py:custom_func_name`; selecting it runs local Python instead.
