---
sidebar_label: n8n
title: Using Promptfoo in n8n Workflows
description: Use a self-hosted n8n worker to run a reviewed Promptfoo suite, verify expected graded coverage, and route pass, failure, and execution error separately.
---

# Using Promptfoo in n8n Workflows

Run a trusted Promptfoo eval from a self-hosted n8n workflow and route a small pass, fail, or error summary to the next node. Provider calls still go to the configured target and any configured graders; publishing a report or sending an alert is a separate choice.

## Prerequisites

| What                                                                                 | Why                                                   |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| **Self‑hosted n8n ≥ v1** (Docker or bare‑metal)                                      | Runs the eval using the Execute Command node.         |
| **Promptfoo CLI** available in the container/host                                    | Needed to run `promptfoo eval`.                       |
| (Optional) **LLM provider API keys** set as environment variables or n8n credentials | Example: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …     |
| (Optional) **Slack / email / GitHub nodes** in the same workflow                     | For notifications or comments once the eval finishes. |

### Shipping a custom Docker image (recommended)

Build from a verified n8n image and install a selected Promptfoo version. Set both build arguments explicitly:

```dockerfile
# Dockerfile
ARG N8N_IMAGE
FROM ${N8N_IMAGE}
ARG PROMPTFOO_VERSION
USER root                      # gain perms to install packages
RUN test -n "$PROMPTFOO_VERSION" && npm install -g "promptfoo@$PROMPTFOO_VERSION"
ENV PROMPTFOO_RUNNING_IN_DOCKER=1
USER node                      # drop back to non‑root
```

Update **`docker‑compose.yml`**:

```yaml
services:
  n8n:
    build:
      context: .
      args:
        N8N_IMAGE: ${N8N_IMAGE:?set a verified n8n image}
        PROMPTFOO_VERSION: ${PROMPTFOO_VERSION:?set a verified Promptfoo version}
    environment:
      OPENAI_API_KEY: ${OPENAI_API_KEY:?set a provider key}
    volumes:
      - ./data:/data # prompts & configs live here
```

Installing dependencies contacts the configured package registry. A key passed through container environment is available to the n8n process and potentially other workflows on that worker; isolate trusted jobs that need it.

## Basic “Run & Alert” workflow

Below is the minimal pattern most teams start with:

| #   | Node                          | Purpose                                                     |
| --- | ----------------------------- | ----------------------------------------------------------- |
| 1   | **Trigger** (Cron or Webhook) | Decide _when_ to evaluate (nightly, on Git push webhook …). |
| 2   | **Execute Command**           | Runs Promptfoo with a unique temporary report path.         |
| 3   | **Code / Set** node           | Parses a summary containing status and counts only.         |
| 4   | **IF** node                   | Routes pass, fail, and error as separate outcomes.          |
| 5   | **Slack / Email / GitHub**    | Sends alert or PR comment when the gate fails.              |

### Execute Command node configuration

```sh
set -eu
: "${PROMPTFOO_EXPECTED_RESULTS:?Set the expected row count from the reviewed suite}"
report_dir=$(mktemp -d)
trap 'rm -f "$report_dir/results.json"; rmdir "$report_dir"' EXIT
exit_code=0
promptfoo eval --no-share -c /data/promptfooconfig.yaml -o "$report_dir/results.json" >/dev/null 2>&1 || exit_code=$?
node - "$report_dir/results.json" "$exit_code" "$PROMPTFOO_EXPECTED_RESULTS" <<'NODE'
const fs = require('node:fs');
const exitCode = Number(process.argv[3]);
const expected = Number(process.argv[4]);
let result;
try {
  result = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).results;
} catch {}
const { successes, failures, errors } = result?.stats || {};
const rows = result?.results;
const hasAssertion = row => typeof row?.gradingResult?.assertion?.type === 'string'
  || row?.gradingResult?.componentResults?.some(item => typeof item?.assertion?.type === 'string');
const hasGraderError = grade => grade?.metadata?.graderError === true
  || (Array.isArray(grade?.componentResults) && grade.componentResults.some(hasGraderError));
const ungraded = Array.isArray(rows) ? rows.filter(row => !hasAssertion(row)).length : undefined;
const graderErrors = Array.isArray(rows) ? rows.filter(row => hasGraderError(row?.gradingResult)).length : undefined;
const valid = [successes, failures, errors].every(n => Number.isSafeInteger(n) && n >= 0)
  && Number.isSafeInteger(expected) && expected > 0 && Array.isArray(rows)
  && rows.length === expected && rows.length === successes + failures + errors;
const status = !valid || ![0, 100].includes(exitCode) || errors > 0 || ungraded > 0 || graderErrors > 0
  || (exitCode !== 0 && failures === 0) ? 'error' : failures > 0 ? 'fail' : 'pass';
console.log(JSON.stringify({ status, successes, failures, errors, ungraded, graderErrors, exitCode }));
NODE
```

Set the working directory to `/data` (mount it with Docker volume) and set it to execute once (one run per trigger).

The command disables automatic report sharing and prints only a summary. Set `PROMPTFOO_EXPECTED_RESULTS` to the independently determined row count for the reviewed suite. The script rejects missing or partial coverage, rows without recorded assertions, and grader errors that carry the `graderError` marker, including marked errors inside failed assertions. Some assertion helpers, including similarity checks, can return an unmarked failure for a service error. Review the suite's assertion types and use separate service-health controls before treating `fail` as a confirmed criterion failure or `pass` as a release decision. The temporary JSON is removed, but Promptfoo may still retain results in its local database or response cache; configure those separately. The script assumes the default failed-test exit code of 100; adapt it if you set `PROMPTFOO_FAILED_TEST_EXIT_CODE`. Route `error` to a stopped or failed workflow, not to the pass path.

:::info
The [Execute Command node](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.executecommand/) runs shell commands on the worker. It is unavailable on n8n Cloud and disabled by default in self-hosted n8n starting with version 2.0.
:::

### Sample “Parse & alert” snippet (Code node, TypeScript)

Use the Code node in JavaScript mode:

```js
const summary = JSON.parse($input.first().json.stdout);
if (!['pass', 'fail', 'error'].includes(summary.status)) {
  throw new Error('Invalid eval summary');
}
return [{ json: summary }];
```

An **IF** node can then route execution:

- `status === 'pass'`: continue the workflow.
- `status === 'fail'`: investigate the failed check; it may include an unmarked grading-service failure.
- `status === 'error'`: stop the workflow and investigate the integration or provider error.

## Evaluating n8n AI Agent prompts and outputs

To test the prompt and model configuration used by an n8n node, reproduce that contract in an eval. This checks the reproduced prompt, not the deployed n8n workflow; use a trusted n8n webhook target when you need to test the actual workflow.

1. Put the agent prompt in a file,
2. Map incoming n8n fields to `tests.vars`, and
3. Assert on the exact JSON or tool-call shape that downstream n8n nodes expect.

This works well when you want to regression-test an agent before wiring it into a larger workflow.

### Validate JSON that downstream n8n nodes consume

If your agent is supposed to emit structured data for a **Set**, **Code**, **Switch**, or **HTTP Request** node, validate the payload directly.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Return a JSON object with route, priority, and reply for this fictional request: {{customer_message}}'

providers:
  - openai:responses:gpt-6-luna

tests:
  - vars:
      customer_message: 'Customer wants to cancel order #4815 and asks for a refund'
    assert:
      - type: contains-json
        value:
          type: object
          required: [route, priority, reply]
          properties:
            route:
              type: string
              enum: [billing, support, sales]
            priority:
              type: string
              enum: [low, medium, high]
            reply:
              type: string
```

Use `contains-json` when the model may wrap JSON in prose or a markdown code block. If your node must return **only** JSON, use [`is-json`](/docs/guides/evaluate-json) instead.

### Validate tool calls for agent workflows

If your n8n setup uses an OpenAI-compatible agent that should call tools before continuing, validate that Promptfoo sees a real tool call and that it matches your schema.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Propose a calendar change for this fictional request: {{user_request}}'

providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      tool_choice: required
      tools:
        - type: function
          function:
            name: propose_calendar_change
            description: Propose a change without modifying a real calendar.
            parameters:
              type: object
              properties:
                summary: { type: string }
              required: [summary]
              additionalProperties: false

tests:
  - vars:
      user_request: "Move tomorrow's standup to 3pm and notify the team"
    assert:
      - type: finish-reason
        value: tool_calls
      - type: is-valid-openai-tools-call
```

These assertions inspect the returned function-call proposal. No calendar is changed and no notification is sent by this config; verify any real n8n dispatch or authorization separately.

### Useful building blocks

- [`/docs/configuration/tools`](/docs/configuration/tools) for defining tool schemas
- [`/docs/guides/evaluate-json`](/docs/guides/evaluate-json) for JSON and schema assertions
- [`examples/openai-tools-call`](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-tools-call) for a concrete OpenAI tool-calling config
- [`examples/eval-tool-use`](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-tool-use) for finish-reason and tool-use checks across providers

## Advanced patterns

### Run different configs in parallel

Make the first **Execute Command** node loop over an array of model IDs or config
files and push each run as a separate item.
Downstream nodes will automatically fan‑out and handle each result independently.

### Version‑controlled prompts

Mount your prompts directory and config file into the container at
`/data`. When you commit new prompts to Git, your CI/CD system can call the
**n8n REST API** or a **Webhook trigger** to re‑evaluate immediately.

### Auto‑fail the whole workflow

Use an explicit failure or stop branch for both `fail` and `error` summaries. If an external CI job invokes the workflow over HTTP, configure and test its response status separately; a node's process exit status does not automatically define the webhook response.

## Security & best practices

- **Keep API keys secret** – store them in the n8n credential store or inject as
  environment variables from Docker secrets, not hard‑coded in workflows.
- **Resource usage** – Promptfoo supports caching via
  `PROMPTFOO_CACHE_PATH`; mount that directory to persist across runs.
- **Timeouts** – wrap `promptfoo eval` with `timeout --signal=SIGKILL 15m …`
  (Linux) if you need hard execution limits.
- **Logging** – keep diagnostic logs restricted and redact prompts, outputs, paths, and credentials before sending them to another system.

## Troubleshooting

| Symptom                                     | Likely cause / fix                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **`Execute Command node not available`**    | Check that your self-hosted n8n instance allows the Execute Command node.                             |
| **`promptfoo: command not found`**          | Promptfoo not installed inside the container. Rebuild your Docker image or add an install step.       |
| **Run fails with `ENOENT` on config paths** | Make sure the prompts/config volume is mounted at the same path you reference in the command.         |
| **Large evals time‑out**                    | Increase the node’s “Timeout (s)” setting _or_ chunk your test cases and iterate inside the workflow. |

## Next steps

1. Combine Promptfoo with the **n8n AI Transform** node to chain evaluations
   into multi‑step RAG pipelines.
2. Use **n8n Insights** (self‑hosted EE) to monitor historical pass‑rates and
   surface regressions.
3. Check out the other [CI integrations](/docs/integrations/ci-cd) ([GitHub Actions](/docs/integrations/github-action), [CircleCI](/docs/integrations/circle-ci), etc) for inspiration.
