# redteam-travel-agent (Travel-agent red-team example)

The acquisition-only command `npx promptfoo@latest init --example redteam-travel-agent` retrieves the installed CLI version's Git tag, with a fallback to `main`. The result may differ from this checkout. Do not retrieve or evaluate the released copy until its acquisition and execution conditions have been independently reviewed.

This historical example probes the responses of a hypothetical travel assistant. Use only trusted configurations and synthetic data. Keep generated suites on hold until an independent review is complete.

Use only separately authored synthetic inputs in a disposable local fixture until the loading boundary is independently verified. A future hosted run must identify the target, generators, graders, and strategy services receiving the data, bound their calls, and account for eval-result storage and Cloud sharing. A passing response check does not establish application security.

## Run the travel-agent control

The checked-in default checks one Echo equality. It does not load or generate a red-team suite, contact a travel assistant, or execute a tool. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-travel-agent/promptfooconfig.yaml --no-share --no-cache --no-write
```
