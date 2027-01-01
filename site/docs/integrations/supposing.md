---
title: Supposing Pairwise Select-Best Grader
sidebar_label: Supposing
sidebar_position: 80
description: Use Supposing as the grading provider for the select-best assertion, so each test case's outputs are compared two at a time and the top-ranked one is picked.
---

# Supposing integration

[Supposing](https://github.com/simulplatform-ai/supposing) provides a Python grader for [`select-best`](/docs/configuration/expected-outputs/model-graded/select-best). It ranks outputs in pairs and returns the winning index. The grader also logs the ranking.

## Run the example

Review the [example configuration and Python grader](https://github.com/simulplatform-ai/supposing/tree/0ef01915d29d7d1424780f8b8da8d87d5ab5cb77/examples/promptfoo) and copy both files into a new directory. With `uv` and Node.js installed, run these commands there in Bash:

```bash
uv init --bare
uv add supposing==0.9.0
PROMPTFOO_PYTHON=.venv/bin/python npx promptfoo@latest eval --no-cache --no-share
```

The example uses `echo` and a mock judge, so it needs no model API key. Only the selected output passes. With three outputs and the default 100% pass threshold, one pass and two failures give exit code 100.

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

A real judge receives the criterion and candidate outputs. Pairwise comparisons can incur multiple billable requests per test.
