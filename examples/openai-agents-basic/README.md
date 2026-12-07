# openai-agents-basic (OpenAI Agents SDK game fixture)

Evaluate a D&D-themed agent that can call four trusted local fixture tools for dice, inventory, character statistics, and scenes. The agent uses OpenAI GPT-6 Luna through the Responses API. Model-selected tool arguments execute locally, and tool results can be sent back to OpenAI; dice results vary. Each test starts a new agent run.

## Fixture tools and agent evaluation

Inspect the released copy separately; `init` follows the installed CLI version's tag, then falls back to `main`:

```bash
npx promptfoo@latest init --example openai-agents-basic
```

For the checked-in version, complete the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately, authorize the model and grader requests, and run from the repository root:

```bash
npm run local -- eval -c examples/openai-agents-basic/promptfooconfig.yaml --no-share --no-cache --no-write
```

The current configuration has nine agent runs with a maximum of 20 turns each and seven hosted rubric judgments. A turn can involve additional paid model requests; the configured turn limit is not a spend cap. Content assertions inspect the answer but do not prove that a tool actually executed. A rubric judge also receives the evaluated content.

Promptfoo OTLP tracing is disabled in this configuration, but the Agents SDK installs its own default OpenAI trace exporter. Review SDK tracing configuration and vendor retention before using sensitive inputs. Enabling Promptfoo tracing adds another collector that may store tool arguments, results, and model spans; it does not replace the SDK exporter. Eval results can also be stored locally or exported.

See the [Agents provider guide](https://www.promptfoo.dev/docs/providers/openai-agents/) for configuration and observed trajectory assertions.
