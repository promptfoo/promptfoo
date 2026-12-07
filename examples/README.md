# examples (Running Examples)

An example in this checkout can differ from the copy distributed with a Promptfoo release. `promptfoo init --example <name>` first requests the example from the installed CLI version's Git tag and falls back to `main` if that ref is unavailable. It does not copy files from your local checkout.

## Run the checked-in version

Use the supported Node.js version in [`.nvmrc`](../.nvmrc), then install the locked dependencies from the repository root. See the [contributor setup](../site/docs/contributing.md#getting-started) for other options. Package installation contacts the registry and can run dependency scripts.

```bash
nvm use
npm ci
npm run local -- eval -c examples/<name>/promptfooconfig.yaml --no-share --no-cache --no-write
```

Replace `<name>` with the example path and read its README and configuration first. Some examples call paid targets or graders, execute trusted local providers, load external datasets, or intentionally fail an assertion. The flags disable Promptfoo sharing, caching, and result writing for that run; they do not disable provider requests, tool execution, telemetry, package downloads, or service-side retention.

## Retrieve a released example

```bash
npx promptfoo@latest init --example <name>
```

Inspect the downloaded files before evaluating them. In particular, the published `0.126.0` examples predate some checked-in Echo starters; older copies may select live services or generated suites. Do not run a released copy as though it were the checked-in starter. Release-specific holds in individual READMEs remain in effect until the matching files and their acquisition conditions have been reviewed.
