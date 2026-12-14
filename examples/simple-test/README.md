# simple-test (Simple Test)

## Prerequisites

- Node.js and npm to run the Promptfoo CLI.
- An OpenAI API key with access to the configured model. This example sends
  requests to OpenAI, including requests for grading, which may incur charges.
- Python 3 available on your PATH for the Python assertion.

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

This example shows a YAML configuration with inline tests.

Run the test suite with:

```bash
npx promptfoo@latest eval
```

The configuration writes evaluation results to `output.csv` in the example
directory. Results may vary because the model generates responses dynamically.

Note that you can edit the configuration to use a CSV test input instead. Set
`tests: tests.csv` and try running it again, or run:

```bash
npx promptfoo@latest eval --tests tests.csv
```
