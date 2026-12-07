# openai-agents-api (OpenAI Hosted Agents API)

Ask an OpenAI hosted agent to compute the sum and count of three numbers with Python. OpenAI receives the task and runs requested commands in its hosted environment; the configuration requests disabled sandbox network access.

## Hosted agent setup and checks

The released example may differ from the checked-in configuration and its execution checks. This command retrieves a release copy only; inspect it separately before evaluation:

```bash
npx promptfoo@latest init --example openai-agents-api
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately with the required Agents and Responses permissions. Run from the repository root:

```bash
npm run local -- eval -c examples/openai-agents-api/promptfooconfig.yaml --no-share
```

The single test creates one hosted session. It checks the JSON answer and requires a `command_execution` item with `status: completed` in provider metadata. That item is evidence of a reported command execution, rather than merely an answer that happens to be correct. The agent can make multiple model or tool requests, and reruns can incur additional charges; the cost estimate covers measured model tokens only. There is no separate model grader.

Promptfoo attempts to delete the session after collecting output. Check `metadata.sessionDeleted`, because cleanup can fail. `retainSession: true` deliberately keeps a successful session until separately deleted. Session execution is not cached, and evaluation results may remain locally.

See the [provider guide](https://www.promptfoo.dev/docs/providers/openai-agents-api/) and the [OpenAI quickstart](https://developers.openai.com/api/docs/guides/agents-api/quickstart).
