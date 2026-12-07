# redteam-travel-agent (Travel-agent red-team example)

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

This historical example probes the responses of a hypothetical travel assistant. Use only trusted configurations and synthetic data. Keep generated suites on hold until an independent review is complete.

Use only separately authored synthetic inputs in a disposable local fixture until the loading boundary is independently verified. A future hosted run must identify the target, generators, graders, and strategy services receiving the data, bound their calls, and account for eval-result storage and Cloud sharing. A passing response check does not establish application security.

The checked-in default checks one Echo equality. It does not load or generate a red-team suite, contact a travel assistant, or execute a tool. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-travel-agent/promptfooconfig.yaml --no-share --no-cache --no-write
```
