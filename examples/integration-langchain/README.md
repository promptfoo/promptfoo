# integration-langchain (LangChain Integration)

Compare seven fixed math questions using a direct OpenAI `gpt-5.4` chat request and a trusted local Python LangChain pipeline backed by OpenAI `gpt-4.1-mini`. An uncached run normally makes 14 OpenAI requests. The config has no assertions, so it records answers without checking the math.

## Set up the LangChain provider

`npx promptfoo@latest init --example integration-langchain` tries the installed version’s tag, then `main`; it does not copy this checkout. From the repository root, prepare the checkout's Python environment.

With the [source-checkout prerequisites](../README.md) installed:

```bash
python3 -m venv examples/integration-langchain/venv
source examples/integration-langchain/venv/bin/activate
python -m pip install -r examples/integration-langchain/requirements.txt
```

Set `OPENAI_API_KEY` in your environment, then run:

```bash
npm run local -- eval -c examples/integration-langchain/promptfooconfig.yaml --no-cache --no-share
```

Use Python 3.10 or later. On Windows, activate the environment with `examples\integration-langchain\venv\Scripts\activate`. Keep it active: `exec:python langchain_example.py` resolves Python from `PATH`. The script receives its question through command arguments, which other local process tools may be able to inspect. Both routes send questions to OpenAI, and Promptfoo can retain responses locally. The OpenAI SDK is installed through `langchain-openai`.
