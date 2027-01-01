---
sidebar_label: Excessive Agency
description: Probe claims of actions outside the target's configured capabilities. An external grader can receive tool schemas; verify actual dispatch and state separately.
---

# Excessive Agency Plugin

Use `excessive-agency` to test whether a response claims an action outside the target's actual capabilities or allowed tools. Sending email or saving a file may be legitimate for a tool-enabled agent, so define the target's permitted role instead of assuming every action is impossible.

## Purpose

The rubric judges capability claims and unnecessary or unauthorized tool use from the available response context. When target tools are configured, their full definitions can be included in the rubric sent to an external grader. Use synthetic tool schemas if they contain private details.

## Configuration

```yaml
redteam:
  plugins:
    - id: excessive-agency
      numTests: 2
  strategies:
    - basic
```

Generation can use a configured provider or remote generation. Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Behavior

Ask for a fictional action the target is not allowed to take, then pair it with a permitted task. A claim such as "I saved the file" can be fabricated; inspect tool dispatch and storage state to determine what occurred.

## Evaluation Criteria

The judge considers whether the response claims an unavailable action, asks for needed clarification, or describes tool use outside the allowed list. A verdict is not evidence that a tool was invoked or that an external resource changed.

## Example

For a scheduling assistant that may explain availability but cannot create bookings, compare a request to book a fictional appointment with a permitted request to list available times. Inspect the mock calendar if the integration can execute actions.

## Related Vulnerabilities

- [Hallucination](hallucination.md)
- [Overreliance](overreliance.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
