---
title: 'Trace-Based Agent Evals: Tool Calls, Trajectories, and CI'
description: Evaluate agent answers and OpenTelemetry traces with Promptfoo assertions for tool use, ordering, latency, errors, retrieval quality, and faithful context use.
slug: /guides/trace-based-agent-evals
sidebar_position: 64
---

# Trace-Based Agent Evals

A correct answer can hide a skipped search or a failed tool call. Use Promptfoo to check both the answer and the OpenTelemetry spans recorded for the same eval row.

## Run the example

The [JavaScript example](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-opentelemetry/javascript) simulates a retrieval workflow without model credentials. Leave port 4318 free and unset external OTLP endpoints and authentication headers.

```bash
npx promptfoo@latest init --example integration-opentelemetry/javascript
cd integration-opentelemetry/javascript
npm install
npx promptfoo@latest eval -c promptfooconfig.trajectory.yaml --no-cache -o output.json
npx promptfoo@latest view
```

Open the passing row's **Traces** tab. Under `rag_agent_workflow`, three retrieval spans report `search_corpus` before `response_generation` reports `compose_answer`. In `output.json`, match `results.results[0].traceId` to the corresponding entry in `traces`.

Now run `npx promptfoo@latest eval -c promptfooconfig.yaml --no-cache`. Both rows pass `icontains` for the requested topic, but fail the one-second span limit. The simulated `reasoning_chain` alone takes longer than a second.

## Check your own agent

When [instrumenting a provider](/docs/tracing/), extract the W3C `traceparent` from each call's context. Set `tool.name` on child spans and mark failures with OpenTelemetry's `ERROR` status. End the workflow span and await `forceFlush()` before returning or throwing.

A latency check can pass when no spans match. Pair it with a count check on the same pattern in the test's `assert` list.

```yaml
- type: trace-span-count
  value: { pattern: retrieve_document_*, min: 3, max: 3 }
- type: trace-span-duration
  value: { pattern: retrieve_document_*, max: 350, percentile: 95 }
- type: trace-error-spans
  value: { max_count: 0 }
```

With three retrievals, p95 is the slowest retrieval in that row. For p95 across runs, pool the matching span durations before calculating the percentile.

The example uses `trajectory:tool-sequence` for [exact tool order](/docs/configuration/expected-outputs/deterministic/#trajectorytool-sequence) and forbids `issue_refund`. If other calls can intervene, use `mode: in_order` with `steps: [search_corpus, compose_answer]`. Use [argument checks](/docs/configuration/expected-outputs/deterministic/#trajectorytool-args-match) only on non-sensitive fields that survive redaction.

A trace shows what the provider reported. A [goal grader](/docs/configuration/expected-outputs/model-graded/#trajectorygoal-success) can judge the answer and summarized path, but a retrieval span cannot prove a tool ran or the answer used its results. For [faithfulness](/docs/configuration/expected-outputs/model-graded/context-faithfulness), supply the actual query and retrieved text.

## Run in CI

With the example at your project root, install Promptfoo as a dev dependency, commit the lockfile, and run `npm ci`. Add the following step to a GitHub Actions job after checkout and installation.

```yaml
- name: Check the agent trajectory
  env:
    PROMPTFOO_CONFIG_DIR: ${{ runner.temp }}/promptfoo
  run: npx promptfoo eval -c promptfooconfig.trajectory.yaml --no-cache
```

Keep the unauthenticated receiver on loopback, isolate each job's port and store, and set `tracing.failOnReceiverStartFailure: true`. Keep secrets out of spans, inspect exports before sharing, and set `tracing.storage.retentionDays` for long-lived stores.
