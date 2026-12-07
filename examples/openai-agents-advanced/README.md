# openai-agents-advanced (OpenAI Agents SDK Sessions and Tracing)

Run three support-agent tests against GPT-6 Luna in one shared in-memory session. The agent remembers a fictional code word, looks up a synthetic order and reads a customer tier from local context. The tests run sequentially; each agent run can make multiple paid model requests. The fixture tools execute locally, and their arguments and results can return to OpenAI.

## Shared-session evaluation

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Retrieve it for inspection only:

```bash
npx promptfoo@latest init --example openai-agents-advanced
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/openai-agents-advanced/promptfooconfig.yaml --no-share
```

Tracing is enabled. The SDK's default exporter can send spans to OpenAI, while Promptfoo's additional OTLP receiver can retain model spans, tool arguments, results and exception details locally. The configured delay only gives batched spans time to arrive; it does not prove that the trace is complete. The support agent requests `store: false` for Responses objects, which does not disable trace export or other vendor retention. No separate model grader is configured.

`promptfooconfig.sandbox.yaml` now runs one authored Echo canary. The retained `agents/workspace-agent.ts` source can give an agent access to host shell processes through `UnixLocalSandboxClient`; do not use it without independently enforced isolation. The client name alone does not establish an operating-system or network boundary.

See the [OpenAI Agents provider guide](https://www.promptfoo.dev/docs/providers/openai-agents/) for sessions and tracing.
