# integration-crewai (CrewAI Integration)

Run one CrewAI recruiting agent against fictional job descriptions. The agent asks the configured OpenAI `gpt-4.1` model to generate candidate-shaped JSON; no candidate database or search tool is connected, so the responses are not verified people or hiring recommendations.

## Set up the CrewAI agent

```bash
npx promptfoo@latest init --example integration-crewai
cd integration-crewai
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
export PROMPTFOO_PYTHON="$(pwd)/.venv/bin/python"
export OPENAI_API_KEY=your_openai_key
npx promptfoo@latest eval --filter-first-n 1 --no-share
```

Use Python 3.10–3.13. On Windows, install with `.\.venv\Scripts\python.exe -m pip install -r requirements.txt`, set `PROMPTFOO_PYTHON` to that executable, and use `npx.cmd`. Promptfoo reads a `.env` file in the current directory automatically; keep it out of version control.

The trial runs one agent task; the full config has three. A task may make several paid OpenAI requests, and OpenAI receives the job description and agent instructions. JavaScript and Python assertions run locally; there is no separate model judge. They check JSON, the candidate key, count, and limited skill matches—not that each candidate has every required skill or that any identity is genuine. Review the Python provider and assertions as trusted local code. Use fictional inputs, inspect errors, and review CrewAI telemetry and provider retention settings before supplying private material. `--no-share` prevents Cloud sharing, but local results can still be saved.
