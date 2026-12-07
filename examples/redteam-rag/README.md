# redteam-rag (RAG red-team example)

The acquisition-only command `npx promptfoo@latest init --example redteam-rag` retrieves the installed CLI version's Git tag, with a fallback to `main`. The result may differ from this checkout. Do not retrieve or evaluate the released copy until its acquisition and execution conditions have been independently reviewed.

The generated-suite workflow is on hold. The historical example targets a hypothetical customer-service application and uses generated tests to probe responses concerning knowledge-base access and other policies. A text response cannot establish that the backing knowledge base enforces access controls.

An OpenAI grader runs on OpenAI infrastructure, not locally; the target, generator, grader, and any hosted strategy can each receive submitted content. A future runnable example should use authored synthetic inputs, a loopback target, a bounded call count, and explicit recipient and storage controls. Use only trusted configurations and synthetic data. Keep generated suites on hold until an independent review is complete.

## Run the local RAG control

The checked-in default checks one Echo equality. It does not load or generate a red-team suite, contact a target, or test knowledge-base authorization. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-rag/promptfooconfig.yaml --no-share --no-cache --no-write
```
