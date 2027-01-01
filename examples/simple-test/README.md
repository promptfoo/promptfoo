# simple-test (Simple Test)

## Prerequisites

- Node.js and npm to run the Promptfoo CLI.
- An OpenAI API key with access to the configured generation model. The
  inline tests also need access to an embedding model for `similar` and a
  grading model for `llm-rubric`. All these requests may incur charges.
- Python 3 on your PATH for the inline Python assertion.

Set your API key in your terminal before running the example:

```bash
export OPENAI_API_KEY="your-api-key"
```

In PowerShell, use `$env:OPENAI_API_KEY = "your-api-key"` instead. Do not commit
your API key to the repository.

You can run this example with:

```bash
npx promptfoo@latest init --example simple-test
cd simple-test
```

## Usage

The default run evaluates both prompts against the five inline tests in
`promptfooconfig.yaml`.

```bash
npx promptfoo@latest eval
```

The configuration writes evaluation results to `output.csv` in the example
directory. Results may vary because the model generates responses dynamically.

The three cases in `tests.csv` still call the generation model. Their assertions
run locally without Python, embeddings or a grading model. To use them, set
`tests: tests.csv` in the configuration or override the inline tests for one run.

```bash
npx promptfoo@latest eval --tests tests.csv
```
