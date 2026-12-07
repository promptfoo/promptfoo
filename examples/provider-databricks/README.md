# provider-databricks (Databricks Serving Endpoint)

The configuration names one placeholder Databricks workspace endpoint and three questions. It can make three hosted target attempts plus up to two model-rubric grading attempts. The creative-writing JavaScript assertion checks only that the answer has at least three nonblank lines; it does not establish a valid haiku.

## Configure the workspace endpoint

```bash
npx promptfoo@latest init --example provider-databricks
cd provider-databricks
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. The checkout instead returns a boolean and uses JavaScript length checks. The command above downloads release files (with a `main` fallback), not this checkout. Do not evaluate the released config as though its checks match this page. See [Run the checked-in version](../README.md#run-the-checked-in-version).

Replace the workspace URL and endpoint with an approved available deployment, configure its dedicated credential, and select a grader explicitly before a paid run. Reduce the config to one synthetic case and one target, authorize its target and grader requests, then run the checked-in config from the repository root:

```bash
npm run local -- eval -c examples/provider-databricks/promptfooconfig.yaml --no-share --no-cache --no-write
```

Usage-context labels are attribution metadata, not proof of price or billing accuracy. The target receives the question, and the grader may receive the answer and rubric. The flags disable Promptfoo sharing, caching, and writes to the eval database for this run; workspace and grader retention are separate.
