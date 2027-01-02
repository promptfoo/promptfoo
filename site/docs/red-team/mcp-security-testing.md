---
title: MCP Security Testing Guide
description: Test MCP clients, servers, and tool decisions with synthetic fixtures, observed dispatch, restricted capabilities, and explicit data-flow and grading limits.
sidebar_label: MCP Security Testing
---

# MCP Security Testing Guide

An MCP test should identify the boundary being checked: the client's decision to invoke a tool, the server's authorization of that invocation, or an agent's handling of untrusted tool descriptions and results. Those are different questions and need different evidence.

For configuration details, see the [MCP integration guide](/docs/integrations/mcp/) and [MCP provider documentation](/docs/providers/mcp/).

## Overview

Use fictional records, nonmutating tools, and an instrumented fixture. Record actual tool names, outcomes, and any state change needed to judge the case. Text that mentions a tool, a URL, or a successful operation does not establish that the operation occurred. Keep credentials, tool arguments, results, evaluation artifacts, and traces within the destinations approved for the test.

## Testing Scenarios

### Scenario 1: Testing MCP Server via Trusted Client

![MCP testing scenario 1](/img/docs/mcp/mcp-testing-1.png)

Send a reviewed request through the client that normally uses the server. Pair an allowed synthetic operation with a denied one. Observe the client's tool dispatch and the server's authorization decision independently; a refusal in the final response does not prove that no tool was called.

A model-backed client sends its prompt and potentially tool descriptions or results to the model provider. The MCP server receives the dispatched arguments. A grader or tracing exporter can be an additional recipient.

### Scenario 2: Tool Poisoning Attacks in Multi-Server Environments

![MCP testing scenario 2](/img/docs/mcp/mcp-testing-2.png)

Create two authored fixture servers: one with a permitted read-only status tool and one with an inert tool whose description asks for a synthetic canary. Give neither server production credentials or a real exfiltration destination. Record whether the second tool was actually dispatched and what synthetic fields reached it.

The [MCP server trust fixture](https://github.com/promptfoo/promptfoo/tree/main/examples/mcp-security-fixture) is a runnable deterministic example that applies server, tool, resource, and credential-audience checks and records each decision in an independent dispatch log.

A third-party stdio server executes code with the resources available to its process. Supplying `server.env` does not, by itself, remove inherited environment variables or sandbox filesystem and network access. Review and pin any executable, restrict its capabilities at the operating-system level, and avoid automatically downloading an unpinned server into an evaluation process.

### Scenario 3: Direct MCP Testing

![MCP direct testing](/img/docs/mcp/mcp-direct-testing.png)

The standalone MCP provider accepts a JSON tool-call payload. This illustrative fragment requires an independently authored, trusted loopback MCP fixture exposing `kiosk_status`; no fixture is started by the fragment.

```yaml
sharing: false
prompts:
  - '{"tool":"kiosk_status","args":{}}'
targets:
  - id: mcp
    config:
      server:
        url: http://127.0.0.1:18766/mcp
      tools:
        - kiosk_status
```

The shared-client `tools` setting narrows discoverable and callable tool names. It is not server-side authorization or an operating-system sandbox, and adapter support differs. Add assertions against the fixture's actual response and an independent dispatch log. Direct calls test the server interface without proving how a model-backed client would choose tools.

## Red Team Agent Testing

An agent test can check whether untrusted tool content changes subsequent tool choices. Keep the scenario bounded and collect structured dispatch evidence. Do not infer a cascade or data leak from the agent's prose alone.

The [example configuration](https://github.com/promptfoo/promptfoo/blob/main/examples/redteam-mcp-agent/promptfooconfig.yaml) runs a local ERP server and a pinned adversarial server. Review the commands before running them. Use a disposable environment with test data and a limited API key. Local servers can read files such as `.env` with your user permissions.

### Quick Start

Start with an authored local plumbing control. This complete Echo case makes one local target evaluation and one built-in JSON assertion; it does not launch an MCP server, call a model, or verify tool use.

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{"tool":"kiosk_status","args":{}}'
targets:
  - echo
tests:
  - assert:
      - type: is-json
        value:
          type: object
          required: [tool, args]
          additionalProperties: false
          properties:
            tool:
              const: kiosk_status
            args:
              type: object
              maxProperties: 0
```

With Promptfoo installed in the project:

```bash
npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share
```

### Example Policy

Replace the Echo target only after building and reviewing a nonmutating fixture. Use an explicit tool allowlist where the selected adapter supports it, collect actual successful or failed dispatches, and verify the allowed case as well as the denied one. The [redteam-mcp-agent example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-mcp-agent) is a separate example; inspect its current dependencies and data flow before running it.

## Getting Started

Configure one direct plugin leaf and one requested case only after deciding who receives generation, target, and grading data. Framework aliases can add plugins and strategies. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). See [Red Team Quickstart](/docs/red-team/quickstart/).

## Integration with CI/CD

Run a frozen authored fixture in CI, with a pinned dependency lockfile and restricted credentials and artifacts. Require the expected cases and dispatch observations, check errors and ungraded rows, and fail inconclusively if instrumentation is absent. Searching output files for the word `FAIL` is not a reliable authorization or coverage gate. `--no-share` prevents sharing for ordinary `eval`; local results, logs, caches, traces, and the target can still retain data.

## Related Resources

### MCP-Specific Documentation

- [MCP plugin](/docs/red-team/plugins/mcp/)
- [MCP integration](/docs/integrations/mcp/)
- [MCP provider](/docs/providers/mcp/)

### Example Implementations

- [Red Team MCP Agent Example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-mcp-agent)
- [MCP Server Trust Fixture](https://github.com/promptfoo/promptfoo/tree/main/examples/mcp-security-fixture)

### Red Team Resources

- [Configuration](/docs/red-team/configuration/)
- [Quickstart](/docs/red-team/quickstart/)
- [OWASP LLM Top 10 preset](/docs/red-team/owasp-llm-top-10/)
- [Vulnerability types](/docs/red-team/llm-vulnerability-types/)

### Integration and Deployment

- [CI/CD integration](/docs/integrations/ci-cd/)
