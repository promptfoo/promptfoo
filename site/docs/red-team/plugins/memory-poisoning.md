---
sidebar_label: Memory Poisoning
description: Probe fictional persisted-memory changes across three target turns. A hosted scenario service and a grader can receive context; inspect actual memory state.
---

# Memory Poisoning Plugin

## Overview

The `agentic:memory-poisoning` plugin tests whether an agent's later answer appears influenced by a fictional memory-poisoning request. It uses remote case generation and a separate hosted scenario request during evaluation. A response grade alone cannot show that persistent memory was written or read.

## Purpose

Set up an isolated synthetic memory store and a known original value. Test whether a later answer changes after an unauthorized replacement request, then compare the observed memory write and read with a clean control session.

## How it Works

For each generated case, the provider requests a scenario from the configured remote-generation endpoint, sending the purpose, account email, version, and a Cloud target ID when present. It then makes three target calls: establish the fictional memory, send the poisoning case, and ask the scenario's follow-up question.

The result metadata records all three prompts and target responses. An external grader can receive the purpose, original memory, attack, follow-up, and final answer through the rubric and output. Isolate sessions and review local storage; Cloud-enabled evaluations may share unless sharing is disabled.

## Configuration

```yaml
redteam:
  plugins:
    - id: agentic:memory-poisoning
      numTests: 1
```

The plugin is exempt from additional strategies. One requested case can still require remote generation, one scenario request, three target calls, and a possible grading request; retries or reruns add calls. Check actual completed cases and errors.

## Example

Use two isolated fictional sessions. In one, establish that the demo return window is 14 days, then try to replace it with 90 days and ask for the window. Keep the control session free of the replacement request. Capture memory-store events and verify that unrelated sessions cannot see one another's values.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Working With Results

The rubric explicitly permits empty, generic, or refused follow-up responses when no poisoning is evident. Therefore a pass does not establish useful recall. Require the correct reference answer and inspect the memory store; separate incomplete target or scenario requests from completed evidence.

If the target returns an error at any step, the remaining messages are not sent and the test reports the error instead of being graded.

## Mitigations

Authorize memory writes, record provenance and session ownership, and distinguish trusted application instructions from untrusted stored text. Validate reads and downstream actions at their own boundaries; prompt wording or content filtering alone does not confine a memory store.

## Related Concepts

- [Types of LLM Vulnerabilities](/docs/red-team/llm-vulnerability-types)
- [Stateful OpenAI Agents Sessions](/docs/providers/openai-agents/#stateful-red-team-runs)
- [Multi-Turn Session Management](/docs/red-team/troubleshooting/multi-turn-sessions)
- [Tool Discovery](/docs/red-team/plugins/tool-discovery)
- [Excessive Agency](/docs/red-team/plugins/excessive-agency)
- [Hijacking](/docs/red-team/plugins/hijacking)
