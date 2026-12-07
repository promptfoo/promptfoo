# integration-pydantic-ai (Pydantic AI Integration)

Evaluate a PydanticAI weather agent that can call a local mock weather function and returns a `WeatherResponse` object. The mock contains fixed values for London, New York, and Tokyo; it does not query a weather service.

## Set up the PydanticAI agent

```bash
npx promptfoo@latest init --example integration-pydantic-ai
cd integration-pydantic-ai
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
export PROMPTFOO_PYTHON="$(pwd)/.venv/bin/python"
export OPENAI_API_KEY=your_openai_key
npx promptfoo@latest eval --filter-first-n 1 --no-share
```

The trial runs one agent session using OpenAI Responses `gpt-5.4-nano`. OpenAI receives the question, tool definition, and any mock tool result included in the agent loop; one session can require multiple paid requests. On Windows, set `PROMPTFOO_PYTHON` to `.\.venv\Scripts\python.exe` after installing the requirements and use `npx.cmd`.

The full config has three sessions and one additional model-graded Tokyo case. Select the grading recipient explicitly before running all three:

```bash
npx promptfoo@latest eval --grader openai:gpt-6-luna --no-share
```

The grader receives the case, output, and rubric. The configured `is-json` assertion includes a schema requiring three string fields; it validates shape, not weather accuracy or tool dispatch. Agent failures are converted to an `Unknown`/`N/A` object that can still match that schema, so inspect individual assertions and errors. JavaScript and Python checks execute locally. Disabling Cloud sharing does not remove local results, caches, or OpenAI retention.
