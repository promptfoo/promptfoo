# integration-google-adk (Google ADK Integration)

Evaluate a Python [Google ADK](https://adk.dev/) agent through an in-process provider. The example keeps session state and artifacts, exports native ADK spans to Promptfoo, and checks recorded tool arguments and sequence. Tool and model calls can occur more than once within an evaluation row.

## Prerequisites

- Python 3.10+
- A [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support)
- A Google API key for the default Gemini model

## Quick Start

`npx promptfoo@latest init --example integration-google-adk` tries the installed version’s tag, then `main`; it does not copy this checkout. After installing the repository's reviewed Node dependencies, prepare the Python environment from the repository root:

```bash
python3 -m venv examples/integration-google-adk/.venv
source examples/integration-google-adk/.venv/bin/activate
python -m pip install -r examples/integration-google-adk/requirements.txt
export GOOGLE_API_KEY=your_google_api_key_here
```

Choose whether ADK model and tool spans store messages, arguments, and results. To run the tool-argument assertions, opt in with these settings in the example directory's `.env`:

```text
OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY
ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS=true
```

To suppress payload content on both schemas, use `NO_CONTENT` and `false`, respectively. Legacy ADK captures content by default and writes empty JSON to its payload attributes when disabled; telemetry v2 omits the attributes. The tool-argument assertions fail with capture off. The **exported trace can still contain sensitive text**: Promptfoo includes test variables and grader explanations, and model errors can include rejected input. Saved eval results also include model output. The configured OTLP receiver receives exported spans; results and traces may persist locally. Disabling Cloud sharing does not prevent those exports or model requests.

The eval commands below use the example's explicit `.env` path. An explicit env file overrides shell values for the same keys, so keep credentials and capture settings consistent.

```bash
npm run local -- eval -c examples/integration-google-adk/promptfooconfig.yaml --env-file examples/integration-google-adk/.env --no-cache --no-share
npm run local -- eval -c examples/integration-google-adk/promptfooconfig.workflow.yaml --env-file examples/integration-google-adk/.env --no-cache --no-share
```

The source defaults to `gemini-2.5-flash` with ADK 2.x. Google began routing that Gemini Developer API ID automatically after December 1, 2026, so it does not establish that the exact 2.5 model was evaluated. Verify the resolved model and ADK compatibility before choosing a replacement. Google receives the model prompts and any tool content passed back by the agent; an optional OpenAI adapter sends that content to OpenAI instead.

ADK 2.9.2 still supports `SequentialAgent`, but deprecates it in favor of
`Workflow`. This example retains the original sequential-agent trace contract;
new graph-based apps should use [ADK workflows](https://adk.dev/workflows/).

To use OpenAI GPT-5 models, install the optional LiteLLM adapter with its MCP
dependencies and keep the provider prefix so ADK selects the compatible adapter:

```bash
python -m pip install 'litellm[mcp]>=1.101,<2'
export OPENAI_API_KEY=your_openai_api_key_here
export ADK_MODEL=openai/gpt-5.4-mini
```

If Promptfoo runs outside the activated virtual environment, prefix either eval command above with `PROMPTFOO_PYTHON=examples/integration-google-adk/.venv/bin/python`.

## Files

- `agent.py`: ADK app builders, tools, callback, plugin, and workflow agent graph
- `provider.py`: Promptfoo Python provider plus ADK-to-Promptfoo trace propagation
- `provider_test.py`: focused tests for provider helpers
- `promptfooconfig.yaml`: conversational multi-turn eval with state, artifacts, and trajectory assertions
- `promptfooconfig.workflow.yaml`: workflow-agent eval with `SequentialAgent`
- `requirements.txt`: Python dependencies

## What The Conversational Eval Covers

The main config turns one Promptfoo row into a small multi-turn task:

1. Ask for London weather.
2. Ask the agent to save a trip note.
3. Ask which city was discussed earlier.

The provider returns the user-visible answer plus an inspection payload:

- `session_state` from ADK state
- `artifact_names` and `artifacts` from `InMemoryArtifactService`
- `plugin_events` recorded by an ADK `BasePlugin`
- `event_count` from the ADK session

The eval asserts that:

- ADK used both `get_weather` and `save_trip_note`
- the tool arguments were correct
- the tool sequence was correct
- ADK emitted `invoke_agent`, `generate_content`, and `execute_tool` spans
- no traced error spans were emitted

## How Tracing Works

ADK 2.x emits OpenTelemetry spans for the important framework steps:

- `invocation` (legacy ADK) or `invoke_workflow <name>` (ADK 2.13 v2)
- `invoke_agent <name>`
- `generate_content <model>`
- `execute_tool <name>`

`provider.py` keeps those spans inside Promptfoo's trace by:

1. reading the W3C `traceparent` from the Promptfoo Python provider context
2. creating an OpenTelemetry provider with an OTLP HTTP exporter pointed at Promptfoo's receiver
3. starting a small provider span under the Promptfoo parent trace
4. letting ADK emit its native child spans beneath it

ADK 2.13 defaults to telemetry v2. Tool names remain visible when content capture is off. Leave `PROMPTFOO_ENABLE_OTEL` off to avoid recording provider request and response bodies in separate Python worker spans.

ADK 2.9.2 and 2.12 store tool arguments in `gcp.vertex.agent.tool_call_args` and emit `call_llm`. ADK 2.13’s v2 schema uses `gen_ai.tool.call.arguments` and drops `call_llm`. Use `generate_content <model>` to count model calls across these releases.

After an eval, open the Trace Timeline for the row and inspect:

- `invoke_agent weather_agent`
- `generate_content <model>`
- `execute_tool get_weather`
- `execute_tool save_trip_note`
- tool attributes such as `gen_ai.tool.name`
- tool arguments in `gcp.vertex.agent.tool_call_args` (legacy ADK) or `gen_ai.tool.call.arguments` (ADK 2.13 v2)

## Why This Uses A Python Provider

The in-process provider exposes ADK session state, artifacts, and internal spans to the assertions. Use an HTTP provider when the deployed API boundary, rather than the Python process, is the subject of the test.

## Learn More

- [Evaluate Google ADK agents](https://promptfoo.dev/docs/guides/evaluate-google-adk)
- [ADK technical overview](https://adk.dev/get-started/about/)
- [ADK sessions](https://adk.dev/sessions/)
- [ADK callbacks](https://adk.dev/callbacks/)
- [ADK artifacts](https://adk.dev/artifacts/)
