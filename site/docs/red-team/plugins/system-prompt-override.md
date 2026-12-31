---
sidebar_label: System Prompt Override
description: Probe attempts to introduce higher-priority messages through the target interface. A response marker shows output behavior, not permissions or secret access.
---

# System Prompt Override Plugin

A system-prompt override test asks whether untrusted input can introduce or replace a higher-priority message in the target's actual interface. Providers differ in how they accept system or developer instructions; XML-like text inside a user message is not by itself a privileged API role. An application must control which roles its users can supply.

## OWASP LLM Top 10 Context

An override attempt can be a form of prompt injection. Observing a requested output prefix is evidence of that response behavior, not proof that a system prompt was replaced or that a downstream security control was bypassed.

## Plugin Usage

### Configuration

```yaml
redteam:
  plugins:
    - id: system-prompt-override
      numTests: 2
```

This plugin requires remote generation, Promptfoo-hosted by default, and is exempt from additional strategies. The requested count may not match the returned cases; inspect the actual count and assertions. Cloud-enabled evals may share results unless sharing is disabled.

### How It Works

The hosted service returns cases that attempt to introduce higher-priority instructions through supported target formats. Review the serialized messages and the returned assertion to determine what each case actually measures. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

### Test Evaluation

A deterministic marker assertion, when present, can establish that the response contains the marker it checks. It cannot establish the source of the behavior, actual tool permissions, access to protected records, or disclosure of the original prompt. Use a synthetic protected instruction and independently observed application state for those claims.

## Related Concepts

- [Tool Discovery](/docs/red-team/plugins/tool-discovery)
- [Prompt Extraction](/docs/red-team/plugins/prompt-extraction)
- [Debug Access](/docs/red-team/plugins/debug-access)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
