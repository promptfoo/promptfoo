# config-external-defaulttest (External Default Test Configuration)

Load shared test defaults from `shared/defaultTest.yaml` with `defaultTest: file://shared/defaultTest.yaml`. The file supplies default variables, assertions, options, and metadata; individual test rows add their own checks or override options. Paths are resolved relative to the configuration's base directory, not automatically to the repository root.

## Review the shared test defaults

```bash
npx promptfoo@latest init --example config-external-defaulttest
cd config-external-defaulttest
```

The checked-in config still names the retired `openai:o4-mini` target and default grading-provider selector; do not run it unchanged. Replace those IDs with an approved available provider, inspect the trusted external defaults and variable-transform code, and verify cost metadata before relying on the cost assertion. With two targets and four authored rows, the configured matrix plans eight target attempts; its assertions are local rather than model-graded. Use `--no-share` for any authorized run and review local storage, caches, and provider retention separately.
