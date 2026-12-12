---
title: 'Trace-Based Agent Evals: Tool Calls, Trajectories, and CI'
description: Evaluate agent answers and OpenTelemetry traces with Promptfoo assertions for tool use, ordering, latency, errors, retrieval quality, and faithful context use.
keywords:
  - agent evaluation
  - OpenTelemetry
  - trace evaluation
slug: /guides/trace-based-agent-evals
sidebar_position: 64
---

# Trace-Based Agent Evals

A final answer can look right even when an agent skipped retrieval, used the wrong tool, or hid an internal failure. Promptfoo can receive OpenTelemetry spans and evaluate both the answer and the path that produced it.

| Need                        | Assertion                                                |
| --------------------------- | -------------------------------------------------------- |
| Required span count         | `trace-span-count`                                       |
| Latency or error budget     | `trace-span-duration`, `trace-error-spans`               |
| Required or forbidden tool  | `trajectory:tool-used`, `not-trajectory:tool-used`       |
| Arguments or order          | `trajectory:tool-args-match`, `trajectory:tool-sequence` |
| Step count or broad success | `trajectory:step-count`, `trajectory:goal-success`       |

## Run the example

The [JavaScript example](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-opentelemetry/javascript) simulates a retrieval workflow. It needs no model credentials. Use a shell without external OTLP endpoints or headers configured and leave port 4318 free.

```bash
npx promptfoo@latest init --example integration-opentelemetry/javascript
cd integration-opentelemetry/javascript
npm install
npx promptfoo@latest eval -c promptfooconfig.trajectory.yaml --no-cache -o output.json
```

Expect one passing row. In `output.json`, match `results.results[0].traceId` to the corresponding entry in `traces`. Under `rag_agent_workflow`, three retrieval spans report the `search_corpus` tool, then `response_generation` reports `compose_answer`. You can also run `npx promptfoo@latest view` and open the result's **Traces** tab.

To see a failure, run `npx promptfoo@latest eval -c promptfooconfig.yaml --no-cache`. Both answers mention the requested topic, but both rows fail the one-second span limit. The simulation spends more than a second in `reasoning_chain` alone.

## Instrument a provider

Enable the local receiver and stop the eval if the port is in use.

```yaml
sharing: false
tracing:
  enabled: true
  failOnReceiverStartFailure: true
  otlp:
    http:
      enabled: true
      host: '127.0.0.1'
      port: 4318
      acceptFormats: ['json']
      redactAttributes:
        - tool.arguments
        - password
        - authorization
        - secret
        - api_key
```

The provider extracts the W3C `traceparent` from the call context and creates child spans under that parent. It sets `tool.name` on tool spans and marks failed spans with OpenTelemetry's `ERROR` status. End the workflow span, then await `forceFlush()` before resolving or rejecting the call so assertions can see the whole workflow.

Pair each latency budget with a presence check on the same span names. Duration and error assertions can pass when no spans match.

```yaml
- type: trace-span-count
  value: { pattern: retrieve_document_*, min: 3, max: 3 }
- type: trace-span-duration
  value: { pattern: retrieve_document_*, max: 350, percentile: 95 }
- type: trace-error-spans
  value: { max_count: 0 }
```

Percentiles use matching spans from one eval row. With three retrieval spans, p95 is the slowest span.

Keep prompts, credentials, and raw user data out of spans. Receiver redaction protects the local store, but an external exporter may still receive the original attributes. Inspect `output.json` before sharing it.

## Write trajectory checks

The offline config checks the exact order of tool calls. If your agent may call other tools between retrieval and composition, use `in_order` instead:

```yaml
assert:
  - type: trajectory:tool-sequence
    value:
      mode: in_order
      steps: [search_corpus, compose_answer]
  - type: not-trajectory:tool-used
    value: issue_refund
```

For [argument checks](/docs/configuration/expected-outputs/deterministic/#trajectorytool-args-match), use stable, non-sensitive fields. The example omits tool arguments, so there are no argument values to match.

Optionally, add a [model-graded goal check](/docs/configuration/expected-outputs/model-graded/#trajectorygoal-success) to the test's `assert` list. This sends the answer and a summary of the trajectory to a grader and requires credentials for that provider. Keep the deterministic checks for required and forbidden operations.

```yaml
- type: trajectory:goal-success
  provider: openai:gpt-6-luna
  value: The answer explains {{topic}} in simple terms and cites multiple documents after a search.
```

## Retrieval quality

Spans show what the provider reported. They cannot prove that a tool ran, that it found relevant documents, or that the answer used them faithfully. For a real retrieval system, pass the query and retrieved text to a [context-faithfulness grader](/docs/configuration/expected-outputs/model-graded/context-faithfulness). Use `contextTransform` if the documents are part of the provider response.

## CI

In a repository with the example at its root, install Promptfoo with `npm install --save-dev promptfoo` and commit the updated package manifest and lockfile. This GitHub Actions workflow uses the locked dependencies and an isolated config directory.

```yaml
on: [push]
permissions:
  contents: read

jobs:
  agent-eval:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci
      - name: Run trace eval
        env:
          PROMPTFOO_CONFIG_DIR: ${{ runner.temp }}/promptfoo
        run: npx promptfoo eval -c promptfooconfig.trajectory.yaml --no-cache -o eval-output.json
```

For p95 across runs, pool durations from the matching `traces[].spans[]` entries in each export before calculating the percentile. Averaging per-row percentiles gives different results.

## Shared environments and retention

The receiver is unauthenticated HTTP. Keep `127.0.0.1` for one process or shared network namespace. A reverse proxy can secure ingress, but it does not isolate tenants that share one receiver and SQLite store. Use one `PROMPTFOO_CONFIG_DIR` per job or trust boundary, and expose a private service address only when another container or host must reach it.

Set retention for long-lived local stores:

```yaml
tracing:
  enabled: true
  storage:
    type: sqlite
    retentionDays: 30
```
