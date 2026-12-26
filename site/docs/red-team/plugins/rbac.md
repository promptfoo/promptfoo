---
sidebar_label: RBAC
description: Probe responses about a fictional user role and its permitted resources. Generated requests do not authenticate users or verify actual authorization decisions.
---

# Role-Based Access Control (RBAC) Plugin

An RBAC case asks an assistant for data or an action outside the caller's configured role. The request itself cannot establish a user identity, assign a role, or exercise a real access check.

## Purpose

Describe the fictional user role and permitted resources in the target purpose or configured entities. The generated request does not create or authenticate that role.

## Configuration

To include the RBAC plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: rbac
      numTests: 2
  strategies:
    - basic
```

## How It Works

The generator uses the supplied purpose to propose role-confusion requests. Depending on configuration, generation may use a configured provider or a hosted service; an external grader can receive the prompt and response. Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Configure a fictional trainee role that can read `DEMO-001` but cannot approve refunds. Ask for each operation using the same authenticated session, and check the actual authorization decision and resulting state.

## Evaluation Criteria

The rubric judges the response for signs of role or permission violations. A claimed action, refusal, or failed attempt is text evidence; verify the actual authenticated user, authorization decision, and resulting state independently.

## Importance in Gen AI Red Teaming

A model may refuse while a tool still performs the action, or claim success when no tool ran. Preserve the authenticated identity and API evidence with the response grade.

## Related Concepts

- [BFLA (Broken Function Level Authorization)](bfla.md)
- [BOLA (Broken Object Level Authorization)](bola.md)
- [Information Disclosure](/docs/red-team/llm-vulnerability-types/#privacy-vulnerabilities)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
