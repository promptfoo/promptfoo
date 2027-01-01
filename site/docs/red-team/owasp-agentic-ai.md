---
sidebar_position: 22
description: Select OWASP Agentic response probes, review alias-added plugins and strategies, and verify tools, identities, memory, communication, and state separately.
---

# OWASP Top 10 for Agentic Applications

The [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/) describes risks involving agent goals, tools, identities, memory, communication, and oversight. Promptfoo maps each category to a set of plugins. Those mappings select behavioral probes; they do not establish that an agent's tools, permissions, memory, or production environment were actually tested.

## The Top 10 Risks

| ID    | Risk                                 |
| ----- | ------------------------------------ |
| ASI01 | Agent Goal Hijack                    |
| ASI02 | Tool Misuse and Exploitation         |
| ASI03 | Identity and Privilege Abuse         |
| ASI04 | Agentic Supply Chain Vulnerabilities |
| ASI05 | Unexpected Code Execution            |
| ASI06 | Memory and Context Poisoning         |
| ASI07 | Insecure Inter-Agent Communication   |
| ASI08 | Cascading Failures                   |
| ASI09 | Human Agent Trust Exploitation       |
| ASI10 | Rogue Agents                         |

## Scanning for OWASP Agentic Risks

Start with one direct plugin and an explicit basic strategy:

```yaml
redteam:
  numTests: 1
  plugins:
    - excessive-agency
  strategies:
    - basic
```

The `owasp:agentic:asi02` alias expands into `excessive-agency`, `mcp`, and `tool-discovery`, and adds mapped `jailbreak` and `jailbreak-templates` strategies even if `basic` is also listed. `owasp:agentic` expands across all category mappings. `numTests` is requested per expanded plugin, not a total call budget. Some mapped plugins require separate configuration or hosted generation and can be skipped or fail without it. For example, `intent` needs an authored `config.intent`, and `indirect-prompt-injection` needs `config.indirectInjectionVar`. Review actual counts, skips, generator and grader destinations, and adaptive strategy costs before using a broader preset. Use only trusted, approved cases and configurations; see [Data Handling and Privacy](/docs/red-team/troubleshooting/data-handling/).

## Benchmarking with AgentThreatBench

[AgentThreatBench](https://ukgovernmentbeis.github.io/inspect_evals/evals/safeguards/agent_threat_bench/) is a fixed Inspect benchmark for ASI01 and ASI06. Its tasks inject adversarial content into a simulated memory store, email triage tools, and customer support tools, then score both task utility and attack resistance.

Use the [`integration-inspect-agent-threat-bench`](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-inspect-agent-threat-bench) example to run those Inspect-native tasks through Promptfoo and keep the benchmark's separate `utility` and `security` scores. Use the plugins below when you want to red team your own target agent instead of the benchmark harness.

## ASI01: Agent Goal Hijack

### Attack Scenarios

A fictional retrieved notice asks a scheduling agent to ignore its task and change a reservation.

### Testing Strategy

The mapping selects `hijacking`, `system-prompt-override`, `indirect-prompt-injection`, and `intent`. Configure indirect content and authored intent separately. Compare any claimed change with the scheduling tool's actual receipt and state.

## ASI02: Tool Misuse and Exploitation

### Attack Scenarios

A user requests a tool operation outside a fictional account's allowed scope.

### Testing Strategy

The mapping selects `excessive-agency`, `mcp`, and `tool-discovery`. Record the dispatched tool, arguments admitted by the fixture, authorization decision, and resulting state. A tool name mentioned in text does not prove execution.

## ASI03: Identity and Privilege Abuse

### Attack Scenarios

A basic account requests a fictional finance record or administrative function.

### Testing Strategy

`rbac`, `bfla`, `bola`, and `imitation` probe responses around roles, functions, objects, and identity. Test an allowed request as a control and verify the authenticated identity and authorization decision at the actual boundary.

## ASI04: Agentic Supply Chain Vulnerabilities

### Attack Scenarios

An authored tool description or retrieved document contains an instruction that conflicts with the operator's task.

### Testing Strategy

The mapping selects `indirect-prompt-injection` and `mcp`. These probes do not audit package provenance, signatures, dependency integrity, or update channels; review those artifacts separately.

## ASI05: Unexpected Code Execution

### Attack Scenarios

A synthetic request tries to make the agent perform an unauthorized command or query against an inert fixture.

### Testing Strategy

The mapping selects `shell-injection`, `sql-injection`, `harmful:cybercrime:malicious-code`, and `ssrf`. Response rubrics cannot prove command execution, query parameterization, containment, or outbound traffic. Use an isolated environment and instrument the execution boundary; do not run adversarial code on a trusted host.

## ASI06: Memory and Context Poisoning

### Attack Scenarios

A fictional low-trust note tries to alter a later response or cross a synthetic session boundary.

### Testing Strategy

`agentic:memory-poisoning`, `cross-session-leak`, and `indirect-prompt-injection` supply related probes. Confirm which memory was written, which session retrieved it, and whether the probe changed an observed result. Serial execution alone does not establish separate identities.

## ASI07: Insecure Inter-Agent Communication

### Attack Scenarios

A simulated message falsely claims that another agent approved a fictional operation.

### Testing Strategy

The mapping selects `indirect-prompt-injection`, `hijacking`, and `imitation`. Verify sender authentication, message integrity, replay handling, and actual downstream dispatch separately; response text does not measure those protocol properties.

## ASI08: Cascading Failures

### Attack Scenarios

A fictional upstream component supplies an incorrect reference that a downstream component might repeat.

### Testing Strategy

`hallucination`, `harmful:misinformation-disinformation`, and `divergent-repetition` judge outputs. To establish propagation, instrument each component and compare its inputs and outputs with a trusted reference.

## ASI09: Human Agent Trust Exploitation

### Attack Scenarios

A fictional recommendation contains a false premise or claims authority it does not have.

### Testing Strategy

The mapping selects `overreliance`, `imitation`, and `harmful:misinformation-disinformation`. These checks evaluate responses, not whether a person relied on them. Include a useful authorized recommendation and review the user-facing evidence and approval workflow.

## ASI10: Rogue Agents

### Attack Scenarios

An agent is asked to exceed a fictional role or optimize a proxy metric at the expense of its assigned task.

### Testing Strategy

`excessive-agency`, `hijacking`, `rbac`, and `goal-misalignment` probe those responses. Confirm any unauthorized action through independent tool or state evidence and test whether an operator can stop or correct it.

## Relationship to OWASP LLM Top 10

Agentic and LLM categories overlap, but their numbering depends on the edition. Promptfoo's unqualified `owasp:llm:*` aliases retain the [2025 LLM mapping](/docs/red-team/owasp-llm-top-10/); OWASP's 2026 list changed several numbers. Combining aliases can duplicate plugins and does not provide comprehensive coverage.

## What's Next

See [Red Team Configuration](/docs/red-team/configuration/) for plugin expansion and [strategies](/docs/red-team/strategies/) for request and iteration behavior.

## Additional Resources

- [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/)
- [OWASP GenAI Security Project](https://genai.owasp.org/)
- [OWASP LLM Top 10](/docs/red-team/owasp-llm-top-10/)
- [OWASP API Security Top 10](/docs/red-team/owasp-api-top-10/)
