# integration-onlinecompiler (OnlineCompiler.io Code Grading)

## What This Example Demonstrates

This example grades model-written programs by running them. A Python assertion sends the code block from each reply
to [OnlineCompiler.io](https://onlinecompiler.io)'s run-tests endpoint with the task's test cases, where it runs in a
fresh sandbox with no network, and passes only when every test passes. The score is the share of tests passed, and the
reason names the first failing test, for example `2 of 3 sample tests passed. Sample 2 expected 2 but the program
printed 8.`

The six tasks are in Python, JavaScript, Java, C++, Go and Rust, so one config compares models across languages
without installing any compiler locally.

You can run this example with:

```bash
npx promptfoo@latest init --example integration-onlinecompiler
cd integration-onlinecompiler
```

The recorded example also sends code and test inputs to OnlineCompiler.io. Use only data you can share with that service.

## Environment Variables

```bash
# Required
export ONLINECOMPILER_API_KEY="your-key"   # from https://onlinecompiler.io (sign in, then API keys)

# For promptfooconfig.yaml only (the recorded config calls no model)
export OPENAI_API_KEY="sk-..."
export ANTHROPIC_API_KEY="sk-ant-..."
```

The Free plan includes 100,000 runs a month with no card. Each test case is one run, so a pass over the six tasks
uses 18 runs per provider.

## Prerequisites

Python 3.10 or newer. The assertion uses only the standard library, so nothing needs installing.

## Running the Example

Grade the recorded answers first. They are stored in `tests.yaml`, and the `echo` provider returns them as the
model's reply, so no model is called:

```bash
npx promptfoo@latest eval -c promptfooconfig.recorded.yaml -j 1
npx promptfoo@latest view
```

Five tasks pass. The word-count answer is wrong on purpose: it splits on single spaces, so it scores 0.67 and the
reason names the test it failed.

Then ask the models in `promptfooconfig.yaml` to write the programs and grade those:

```bash
npx promptfoo@latest eval -j 1
```

`-j 1` runs one test case at a time. The Free plan runs 4 programs at once; above that the API answers 429 with a
`Retry-After` header, which the assertion waits out and retries, so higher concurrency still works but waits.

## Files

- `onlinecompiler_assert.py`: the assertion (`get_assert`). Takes the first fenced code block of the reply, calls
  `POST /api/run-tests/`, and returns pass, score and reason.
- `tests.yaml`: the tasks. Each sets `language`, `compiler`, `task`, `tests` and a recorded `answer`.
- `promptfooconfig.yaml`: asks each provider for the programs.
- `promptfooconfig.recorded.yaml`: grades the recorded answers.
- `onlinecompiler_assert_test.py`: unit tests for the assertion (`python -m unittest onlinecompiler_assert_test.py`).

## Adding Your Own Tasks

Add an entry to `tests.yaml` with `language`, `compiler` (an id from
[the compiler list](https://onlinecompiler.io/docs/compilers), such as `python-3.14`), `task` and `tests`, a JSON list
of `{"input", "expected_output"}`. The tests are JSON text rather than a YAML list because Promptfoo turns a list var
into one test case per item. Outputs are compared after trimming trailing whitespace.
