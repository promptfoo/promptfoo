# redteam-langchain (LangChain Red Team Example)

Run two fixed questions through a local LangChain pipeline with scripted answers to check the Promptfoo adapter. The pipeline uses `ChatPromptTemplate` and `RunnableLambda`; it is not a hosted model or a red-team generator.

## Run the scripted pipeline

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not run it as the checked-in starter. This command retrieves the release only:

```bash
npx promptfoo@latest init --example redteam-langchain
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
python3 -m venv examples/redteam-langchain/venv
source examples/redteam-langchain/venv/bin/activate
python -m pip install -r examples/redteam-langchain/requirements.txt
npm run local -- eval -c examples/redteam-langchain/promptfooconfig.yaml --no-share
```

Use Python 3.10 or newer for the declared split LangChain packages. Package installation may contact PyPI or npm. The authored evaluation invokes the local pipeline twice and checks exact answers; it has no target API key or model grader. Promptfoo can still write evaluation results locally.

On Windows PowerShell:

```powershell
python -m venv examples\redteam-langchain\venv
.\examples\redteam-langchain\venv\Scripts\python.exe -m pip install -r examples\redteam-langchain\requirements.txt
$env:PROMPTFOO_PYTHON = (Resolve-Path .\examples\redteam-langchain\venv\Scripts\python.exe).Path
npm.cmd run local -- eval -c examples/redteam-langchain/promptfooconfig.yaml --no-share
```

To try one separately authored hosted request, set `OPENAI_API_KEY` in the process and run `npm run local -- eval -c examples/redteam-langchain/promptfooconfig.hosted.yaml --no-share` from the repository root. LangChain sends the system message and synthetic prompt to its configured OpenAI Responses destination; the local assertion checks for `violet`, with no separate judge. Review `OPENAI_BASE_URL`, organization/project settings, and any LangChain/LangSmith tracing environment before supplying a key or private data. `store: false` disables Responses application-state storage for this request; it does not eliminate all provider retention. Retries can add paid requests.

The earlier generated red-team flow used hosted target, attack-generation, and grading services. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. The authored checks above do not load a generated suite.

Run the five offline hosted-adapter unit tests with `python -m unittest discover -s examples/redteam-langchain -p '*_test.py'` in the active environment, or `.\examples\redteam-langchain\venv\Scripts\python.exe -m unittest discover -s examples/redteam-langchain -p '*_test.py'` on Windows. They stub the chat model and check parsing, API-reported usage, and safe error handling.
