# provider-python (Custom Python provider)

The checked-in default calls a trusted local `provider.py` script once, checks its scripted response, and needs no model or grader credential. Python provider code runs with the host process’s filesystem, environment, and network permissions; it is not sandboxed.

## Inspect the local provider fixture

Retrieve a released copy for separate inspection:

```bash
npx promptfoo@latest init --example provider-python
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. That can produce 12 target rows and up to eight grading attempts, in addition to executing configuration helpers. Do not run that released copy as the scripted default or assume its compatibility has been verified.

Install Python 3.10 or later and complete the [checkout setup](../README.md#run-the-checked-in-version). From the repository root, run:

```bash
npm run local -- eval -c examples/provider-python/promptfooconfig.yaml --no-share --no-cache --no-write
```

For the optional hosted adapter and dependency regression checks, install the checked-in requirements in a virtual environment. On macOS or Linux, from the repository root:

```bash
python3 -m venv .venv-provider-python
source .venv-provider-python/bin/activate
python -m pip install -r examples/provider-python/requirements.txt
export PROMPTFOO_PYTHON="$(pwd)/.venv-provider-python/bin/python"
python -m unittest discover -s examples/provider-python -p '*_test.py'
```

On Windows PowerShell, use `.\.venv-provider-python\Scripts\python.exe` for installation and tests, and set `PROMPTFOO_PYTHON` to that executable. The requirements and regression checks cover the example’s SDK and transport dependencies.

Only after reviewing the OpenAI recipient and billing, set `OPENAI_API_KEY` privately and opt into the separate checked-in hosted config from the repository root:

```bash
npm run local -- eval -c examples/provider-python/promptfooconfig.hosted.yaml --no-share --no-cache --no-write
```

That adapter sends one synthetic prompt to OpenAI GPT-6 Luna through the pinned Responses endpoint, requests `store:false`, and disables SDK retries. Its local assertion checks only for nonblank output. Charges, provider retention, and CLI telemetry can still apply; missing usage is unmeasured, not zero. See the [Python provider guide](https://www.promptfoo.dev/docs/providers/python/).
