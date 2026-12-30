# examples (Running Examples)

Review an example's README and configuration before running it. Some examples execute local code, send data to paid providers or graders, or intentionally fail assertions.

## Download one example

```bash
npx promptfoo@latest init --example eval-custom-grader-csv
cd eval-custom-grader-csv
```

By default, `init` looks up the example at the CLI version's Git tag and falls back to `main`. The files can differ from a local checkout. Follow the downloaded README for that version.

## Run the checked-in version

From the repository root, use the Node.js version in [`.nvmrc`](../.nvmrc) and install the locked dependencies.

```bash
nvm use
npm ci
npm run local -- eval -c examples/eval-custom-grader-csv/promptfooconfig.yaml --no-share --no-cache --no-write
```

This command uses the local CLI. The flags disable sharing, caching, and saving the run to Promptfoo's database. File exports requested with `outputPath` or `--output` still run.
