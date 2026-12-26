---
title: Supposing Pairwise Select-Best Grader
sidebar_label: Supposing
sidebar_position: 80
description: Use Supposing as the grading provider for the select-best assertion, so each test case's outputs are compared two at a time and the top-ranked one is picked.
---

# Supposing integration

[Supposing](https://github.com/simulplatform-ai/supposing) is an open source (Apache-2.0) Python library for ranking documents with LLM judges. A model compares them two at a time against a criterion written in plain words, and the comparisons become a ranking with a range of likely places for each document.

Its Promptfoo grader is a Python grading provider for the [`select-best`](/docs/configuration/expected-outputs/model-graded/select-best) assertion. It compares the outputs of one test case in pairs and answers with the index of the top-ranked one. The full ranking, with each output's range of places, goes to Promptfoo's log.

## Run the example

The example in the Supposing repository uses the `echo` provider and Supposing's `mock` judge, so it runs offline with no API key:

1. Copy `promptfooconfig.yaml` and `supposing_grader.py` from [`examples/promptfoo`](https://github.com/simulplatform-ai/supposing/tree/main/examples/promptfoo) into a folder.

   If the grader appends the ranking to its answer, use `"output": str(best)` in the return value so `select-best` receives only the winning index. Keep the `print` call to log the full ranking.

2. Install Supposing in a virtual environment there, point [`PROMPTFOO_PYTHON`](/docs/providers/python) at it, and run the eval:

   ```sh
   uv init --bare
   uv add supposing
   PROMPTFOO_PYTHON=.venv/bin/python npx promptfoo@latest eval --no-cache
   ```

The mock judge picks the second reply (`[[q=0.9]]`). Expect one pass and two failures. With the default 100% pass threshold, the CLI exits with code 100 because only the winner passes `select-best`.

The assertion looks like this:

```yaml
tests:
  - vars:
      topic: the late delivery
    assert:
      - type: select-best
        value: Which reply to an angry customer is most likely to keep them? Prefer specific, short and honest.
        provider:
          id: file://supposing_grader.py
          config:
            judge: mock
```

## Use a real judge

Replace `judge: mock` with a real judge and replace `echo` with the providers you are comparing. The judges and their settings are in the [Promptfoo guide](https://rank.supposing.app/docs/guides/promptfoo/) in Supposing's docs.
