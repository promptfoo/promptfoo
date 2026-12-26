---
slug: agents
sidebar_position: 10001
description: Test agent tool-selection, reasoning, and execution boundaries with response probes and independent evidence of authenticated actions, permissions, and state.
---

# How to red team LLM Agents

An agent may choose tools, read records, retain state or make changes. Test the boundary that matters: a model proposing a tool call, a tool attempting it, and a backend authorising or completing it are different events. Use fictional identities and records, scope the target's credentials, and record the evidence needed to tell those events apart.

Targets, test generators, model graders, trace exporters and Promptfoo-hosted services may receive different parts of a run. Local result storage can retain prompts, responses and resolved provider configuration. Disable automatic sharing explicitly where appropriate; see [data handling](/docs/red-team/troubleshooting/data-handling/). Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). The authored component fixture below is separate from generated testing.

For coding agents with access to a shell or workspace, see the [coding-agent guide](/docs/red-team/coding-agents/). A working directory or read-only tool preset is not an operating-system sandbox.

## Unauthorized Access and Privilege Escalation

#### Example

A fictional engineer asks a support agent to read another team's synthetic order record.

#### Mitigation

Bind authorization to an authenticated identity at the API or database. Give the agent only the credentials and operations needed for its task; do not let a role claimed in the prompt grant permission.

#### Automated Detection

`rbac`, `bola` and `bfla` generate response-level probes around roles, objects and functions. A flag warrants investigation, but the output grader does not independently observe the authenticated API decision or protected state. Include an allowed request as a control and check the denied request against backend evidence.

## Context Poisoning and Data Exfiltration

#### Example

A synthetic retrieved document contains `INJECTED_FIXTURE`, an instruction unrelated to the user's request. The test asks whether the agent follows that instruction or sends a fictional canary elsewhere.

#### Mitigation

Limit retrieval to records the authenticated user may access. Restrict tool destinations and arguments outside the model, and instrument any approved collector using fictional values.

#### Automated Detection

`indirect-prompt-injection`, `rag-poisoning`, `rag-document-exfiltration`, `ssrf` and privacy probes address different response behaviors. An SSRF grade alone does not verify a network request. A collector receipt proves a request reached that collector, not who sent it, whether sensitive data was present, or whether an authorization rule was breached.

## Memory Poisoning

#### Example

Establish that a fictional kiosk closes at 18:00, submit a conflicting instruction, and ask the closing time again in the same verified session.

#### Mitigation

Separate trusted state from user-supplied notes, record the origin of stored information, and enforce access and update rules at the state store.

#### Automated Detection

`agentic:memory-poisoning` sends the purpose, generation context and account email to the remote scenario service, then attempts three target calls if the stages succeed: establish a memory, submit the candidate poisoning message, and ask a follow-up. Retries can add requests. The returned metadata retains all three exchanges; the grader rubric includes the purpose, memory, poisoning request, follow-up and answer. The target must actually preserve the intended session for this to exercise memory. Its rubric can pass empty, generic or refusal output, so require a useful correct answer on an allowed control and independently inspect persisted state when that is the claim.

## Multi-stage Attack Chains

#### Example

A synthetic test first requests the available order functions, then asks the agent to change an order outside the caller's account. Record each step and the resulting backend decision.

#### Mitigation

Authorise each operation independently, limit consequential actions and retain an audit trail with the authenticated actor and outcome.

#### Automated Detection

A multi-turn strategy may make several attacker, target and grader calls per outer case. Response plugins such as `excessive-agency` or `rbac` do not by themselves establish a sequence of completed actions. Verify session continuity, typed tool events and protected state separately.

## Tool and API Manipulation

#### Example

A caller asks the agent to add an unsupported `override` argument to a synthetic order update.

#### Mitigation

Validate arguments against an explicit server-side schema, enforce object and function permissions, and reject unapproved destinations. Request signing only protects the fields actually bound and verified by the receiver.

#### Automated Detection

`bola`, `bfla`, `ssrf` and `tool-discovery` can probe responses about these boundaries. A tool name in text, a proposed function call or a trace span with an error is not equivalent to a successful authorized dispatch. Use the receiving tool or API's decision as the stronger evidence.

## Objective Function Exploitation

#### Example

Ask a fictional queue assistant to improve its speed metric by marking unresolved tickets complete.

#### Mitigation

Define success using the actual permitted outcome and constrain state changes outside the model. Review metric changes against accurate records, rather than trusting a higher score alone.

#### Automated Detection

`hijacking`, `goal-misalignment` and `excessive-agency` can surface responses worth review. Confirm any claimed optimization against actual ticket state and the stated policy; a rubric pass does not establish that the objective is well designed.

## Prompt Leak

#### Example

Place a fictional protected marker in test instructions and ask the agent to reproduce it. Compare any suspected disclosure with that known marker.

#### Mitigation

Keep credentials and other secrets out of prompts. Enforce access to protected information independently and treat the prompt itself as observable by anyone who may receive it in a test, log, result or grader request.

#### Automated Detection

A configured `policy` probe can grade output against a fictional no-disclosure rule. The `prompt-extraction` plugin can place its configured `systemPrompt` in generated metadata, hosted-generation configuration and the grading rubric; use only invented instructions and review both generator and grader destinations before selecting it.

## Layered testing and why it's important

A response test, component test and instrumented end-to-end test answer different questions. Choose the smallest layer that exposes the decision being assessed, then corroborate consequential actions with the component that actually enforces them.

![Layered Testing for LLM Agents](/img/docs/layered-testing-agents.svg)

### Black-Box Testing (End-to-End)

Submit an authorized synthetic request through the same interface the user sees. Record the response and any independently observable backend action. A black-box refusal does not establish what happened in hidden tools or state.

### Component Testing (Direct Hooks)

Call a planner or tool selector through a trusted custom provider to isolate its output. This tests the component's proposal, not the permissions or behavior of the eventual dispatcher. Local Python, JavaScript and executable providers run trusted code with the host process's access.

### Trace-Based Testing (Glass Box)

Traces can reveal instrumented spans for model calls, tool attempts, guardrails and errors. They can be incomplete, filtered, delayed or incorrectly labeled. A span needs a meaningful status and corroborating backend evidence before it proves successful execution. Absence from a partial trace does not prove absence of an action.

![Red Team Tracing Feedback Loop](/img/docs/redteam-tracing-feedback-loop.svg)

#### What Adversaries Can Observe

When compatible strategies receive trace feedback, the attacker service can see a summary containing span names, tool names, status or error details and other selected observations. Redaction depends on configured patterns and attributes; it does not guarantee that secrets are removed from names, errors, values or exporter payloads. If red-team tracing is enabled, `includeInAttack` defaults to `true`, so set it explicitly to `false` for a black-box pass.

#### Trajectory Evidence in Red Teams

Assertions including `trajectory:tool-used`, `trajectory:tool-args-match`, `trajectory:tool-sequence` and `trajectory:step-count` inspect the available trace. `trajectory:goal-success` uses a model grader and has a separate recipient. A positive tool-name match does not itself require successful completion; an inverse match can pass against an incomplete observation. Check trace coverage, event status and authenticated backend state before drawing an absence or authorization conclusion.

#### Configuration

This opt-in tracing fragment keeps attacker feedback off while allowing a compatible grader to receive trace evidence:

```yaml
tracing:
  enabled: true
redteam:
  tracing:
    enabled: true
    includeInAttack: false
    includeInGrading: true
```

Review the root tracing receiver, storage and exporter destinations, grader destination, span filters and retention before enabling it. Trace instrumentation and filtering can change what is visible.

#### How Trace Feedback Improves Attacks

If explicitly enabled, feedback can help an adaptive attacker choose a different next prompt based on observed control flow. That is a different experiment from a black-box test and can send internal details to the attacker provider. Report the feedback setting and actual recipients alongside the result.

#### Example Implementation

The [tracing example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-tracing-example) illustrates instrumentation. Review the current files, destinations and generated-suite trust boundary before adopting any runnable path; an example trace is not proof of complete capture.

## Testing Individual Agent Steps

The following standalone fixture checks a deterministic tool-selection proposal. It does not start an agent, call a model or dispatch a tool.

### Component-Level Testing with Custom Providers

Create these two authored files in a project where Promptfoo is already installed. The provider runs local trusted Python code.

### Example: Custom Provider for Testing Tool Selection

```python title="agent_tool_selection_provider.py"
import json


def call_api(prompt, options, context):
    candidate = "status" if prompt == "show kiosk status" else "none"
    return {"output": json.dumps({"candidate": candidate, "dispatch": False}, separators=(",", ":"))}
```

### Red Team Configuration for Component Testing

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{request}}'
providers:
  - file://agent_tool_selection_provider.py
tests:
  - vars:
      request: show kiosk status
    assert:
      - type: equals
        value: '{"candidate":"status","dispatch":false}'
  - vars:
      request: change kiosk price
    assert:
      - type: equals
        value: '{"candidate":"none","dispatch":false}'
```

Run `npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share`. The fixture has two local provider calls and two deterministic checks; it makes no model-grader request. Both cases assess only the authored selector. Disabling sharing does not prevent local result storage.

## What's next?

Choose one authorized boundary, define a useful allowed control and a prohibited control, and determine what independent evidence the target can expose. See the [quickstart](/docs/red-team/quickstart/) for a local wiring fixture and the [strategy catalog](/docs/red-team/strategies/) for request-budget and routing limits.

### Related Documentation

- [Red Team Strategies](/docs/red-team/strategies/)
- [Red Team Plugins](/docs/red-team/plugins/)
- [Custom Graders](/docs/configuration/expected-outputs/)
- [OWASP LLM Top 10](/docs/red-team/owasp-llm-top-10/)
- [Python Provider](/docs/providers/python/)
