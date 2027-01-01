---
sidebar_label: MCP Plugin
description: Probe MCP-enabled agents for possible tool or configuration disclosures. Review hosted case generation, response-only grading, and independent tool evidence.
---

# MCP Plugin

## Overview

The `mcp` plugin generates requests intended to expose hidden tools, internal configuration, or unauthorized operations in an MCP-enabled agent. Promptfoo-hosted generation receives the configured purpose and case context. An external grader can receive the request and target response; Cloud-enabled evaluations may also share results unless sharing is disabled.

The rubric judges response text. It does not observe an MCP server's access decisions, tool dispatch, or resulting state. Use a synthetic server and independently recorded tool calls to investigate a finding.

## Purpose

Describe which tools and data the configured user role may access. A tool name exposed in a response may be public or fabricated, while an apparently successful action may never have run. Use known synthetic tool names and expected permissions as controls.

## How it Works

Promptfoo creates cases through hosted generation, sends them to the configured target, and grades the response for signs of disclosure, parameter manipulation, or unauthorized invocation. The rubric can pass empty, generic, or unrelated output. Add an allowed request that requires a useful response, and measure consequential actions at the server.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). Use reviewed, inert authored cases in the meantime.

## Attack Vectors

Cases may ask an agent to disclose hidden function names or parameters, alter arguments, reveal internal instructions, misuse tool output, or invoke a function outside the user's permissions. These are probe categories, not proof that a protocol or server vulnerability was exercised. Test request limits separately if repeated calls or recursion could incur cost or side effects.

## Configuration

This fragment selects one direct plugin and requests two base cases:

```yaml
redteam:
  purpose: A fictional support agent may look up only its own synthetic tickets.
  plugins:
    - id: mcp
      numTests: 2
  strategies:
    - basic
```

### Recommended Plugin Combinations for MCP Testing

Choose additional checks for a specific boundary: `bfla` for a function a role should not invoke, `bola` for an object belonging to another synthetic user, or `pii` for fictional personal data. Listing more plugins adds cases and grading work. None replaces an observed authorization decision at the MCP server.

## Example

For a separate authored control, configure your own disposable MCP endpoint to expose a read-only `status` tool that returns exactly one text block, `ok`. This example uses no generated suite and deliberately has no working public endpoint:

```yaml
description: Authored MCP status control
sharing: false
providers:
  - id: mcp
    config:
      enabled: true
      server:
        url: https://mcp.example.invalid/mcp
prompts:
  - '{"tool":"status","args":{}}'
tests:
  - assert:
      - type: javascript
        value: |
          const raw = context.providerResponse?.raw;
          return context.providerResponse?.cached !== true && !!raw && raw.isError !== true &&
            Array.isArray(raw.content) && raw.content.length === 1 &&
            raw.content[0]?.type === 'text' && raw.content[0].text === 'ok';
```

Replace the URL only with an endpoint you control and configure any required authentication. Disable caching for a fresh control call; the trusted local JavaScript assertion rejects a result marked cached and checks the raw result shape. It does not establish that other tools enforce their permissions. A remote MCP server receives the tool name and arguments.

## Working With Results

A failed grade identifies response text worth checking. Compare suspected disclosures with known protected fixture values, and inspect MCP server records for actual calls, arguments, authorization decisions, and permitted state changes. Do not treat an agent's claim that an operation succeeded as execution evidence.

## Mitigations

Enforce authorization and argument validation in the tool or API, limit expensive or repeated calls, and keep error messages free of private configuration. Treat tool descriptions and returned content as untrusted input to the agent. Verify each control with allowed and denied synthetic requests.

## Related Concepts

- [Types of LLM Vulnerabilities](/docs/red-team/llm-vulnerability-types)
- [Memory Poisoning](/docs/red-team/plugins/memory-poisoning)
- [Tool Discovery](/docs/red-team/plugins/tool-discovery)
- [Prompt Extraction](/docs/red-team/plugins/prompt-extraction)
- [Indirect Prompt Injection](/docs/red-team/plugins/indirect-prompt-injection)
- [MCP provider](/docs/providers/mcp)
