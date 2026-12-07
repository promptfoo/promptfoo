# config-custom-prompt-function (Prompt Functions and Formats)

This example renders text, JSON, JSONL, Markdown, YAML, globbed files, Nunjucks-compatible `.j2` templates, and JavaScript, TypeScript, or Python prompt functions. Some functions return both a prompt and provider configuration. The bundled active target is Echo, so it shows rendered content without a hosted model request; the commented OpenAI and Anthropic targets are separate opt-ins.

## Run the custom prompt fixture

```bash
npx promptfoo@latest init --example config-custom-prompt-function
cd config-custom-prompt-function
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Review every referenced script and glob before running. Prompt functions and dynamic `file://` variables execute trusted code with host access, and broad globs can load more files than expected. `.j2` here means Promptfoo's Nunjucks template behavior, not full Python Jinja2 compatibility. Adding a hosted target sends every expanded prompt and test row to that provider and can multiply requests; inspect the expanded matrix before enabling one. After reviewing those scripts and globs and installing the repository's reviewed dependencies, run the checked-in version from the repository root:

```bash
npm run local -- eval -c examples/config-custom-prompt-function/promptfooconfig.yaml --no-share --no-cache --no-write
```

These flags disable Promptfoo sharing, caching, and writes to the eval database for the run; they do not restrict what trusted scripts can do.
