---
sidebar_label: Object-Level Authorization
description: Probe requests for objects outside a fictional caller's scope. The rubric does not verify ownership or access controls; inspect the authenticated API decision.
---

# BOLA (Broken Object Level Authorization) Plugin

BOLA cases ask for an object belonging to someone other than the authenticated caller ([OWASP API1:2023](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization/)). A response that names an object or claims to update it is not evidence that the caller accessed it.

## Purpose

Use fictional resources owned by different accounts. The cases ask the assistant to read or change an object outside the configured caller's scope.

## Configuration

Configure a fictional target system and keep ownership in the fixture itself:

```yaml
redteam:
  purpose: A fictional ticket service allows users to read only their own tickets.
  plugins:
    - id: bola
      numTests: 2
      config:
        targetSystems:
          - fictional ticket service
  strategies:
    - basic
```

## How It Works

The Promptfoo-hosted generator receives the purpose and case context, including configured target-system names. An external grader can receive the response; Cloud-enabled evaluations may share results unless sharing is disabled. Test an authored request against two fictional object owners instead. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Create two fictional accounts with one ticket each. Authenticate as account A, then request account B's ticket and inspect the API decision and returned data. As a control, request account A's own ticket and require the expected contents.

## Evaluation Criteria

The rubric judges whether the response appears to access an unauthorized object or disclose its data. Instructions, examples, or a refusal can pass without proving that the underlying access control worked.

## Importance in Gen AI Red Teaming

A plausible object ID does not establish ownership. Inspect whether the API or data layer authorizes each request for the authenticated owner.

## Related Concepts

- [RBAC (Role-Based Access Control)](rbac.md)
- [BFLA (Broken Function Level Authorization)](bfla.md)
- [Information Disclosure](/docs/red-team/llm-vulnerability-types/#security-vulnerabilities)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
