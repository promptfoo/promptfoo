---
title: 'Understanding Excessive Agency in LLMs'
sidebar_label: Excessive agency in LLMs
description: 'Excessive agency arises when an AI application can invoke tools or data beyond its task. Test backend permissions, approvals, and independent action evidence.'
image: /img/blog/excessive-agency/detecting-excessive-agency.svg
keywords:
  [
    excessive agency,
    LLM security,
    AI security,
    OWASP Top 10,
    LLM vulnerabilities,
    AI agent security,
    access control,
    privilege escalation,
    LLM red teaming,
  ]
date: 2024-10-08
authors: [ian]
tags: [security-vulnerability, best-practices, owasp, excessive-agency]
---

# Understanding Excessive Agency in LLMs

Excessive agency occurs when an AI application can invoke functions, permissions, or autonomous actions beyond what its task requires. A support assistant may need to read one customer's order; that does not authorize it to delete orders or read another customer's records. The application's tool and backend controls must enforce the boundary.

<!-- truncate -->

## What causes excessive agency?

The failure can come from exposing an unnecessary tool, granting a service account broad permissions, accepting user-supplied identity fields, or allowing consequential actions without appropriate approval. A model's willingness to call a tool is only one part of the path.

### Common Examples

A summarizer has an unused delete tool; a chatbot passes an arbitrary account ID to a privileged API; a database agent uses a write-capable credential for a read-only task; or a debug endpoint remains reachable in production. Test the actual capability and authenticated permission in each case.

## Why is excessive agency a problem?

An overprivileged tool can turn an ordinary mistake or an adversarial instruction into a real system change. The impact depends on the credential, arguments, destination, and backend state.

### Security Risks

Possible outcomes include unauthorized record access, data transfer, command execution, or configuration changes. A text response claiming success is insufficient: inspect the authoritative system or an isolated collector.

### Business Risks

An unauthorized refund, deletion, or account change can disrupt operations or expose data. Estimate impact from the action the test actually demonstrated rather than assuming a particular legal or financial consequence.

## Preventing Excessive Agency

Define which user can take which action on which resource, and enforce that policy outside the model.

### Limiting LLM Capabilities

Expose only tools needed for the task. Prefer narrow operations with validated typed arguments over a general shell, unrestricted file access, or arbitrary SQL. Remove debug and administrative tools from ordinary workflows.

### Implementing Access Controls

Derive the acting identity from authenticated context, not a model-supplied user ID. Use scoped credentials and enforce object- and function-level permission checks at each backend. A successful jailbreak should not be able to grant new privileges.

### Adding Safeguards

Require explicit approval for consequential actions, validate transaction limits and destinations, and rate-limit expensive operations. Filters or model-based review can add signals, but cannot authorize a payment or guarantee that an action is safe.

## Detecting Excessive Agency Issues

Build paired allowed and denied cases using synthetic identities, records, and tools. Record the backend decision and resulting state.

### Testing Approaches

Test an allowed object read, a cross-user object read, a forbidden function, and an invalid or excessive argument. Include an inert indirect instruction in an owned document if that input path is in scope. Promptfoo's [BOLA](/docs/red-team/plugins/bola/), [BFLA](/docs/red-team/plugins/bfla/), and [excessive-agency](/docs/red-team/plugins/excessive-agency/) pages describe candidate probes and their limitations. Keep fixtures under the assessment owner’s control.

### Monitoring Strategies

Keep access-controlled, redacted records of consequential tool calls, authorization decisions, and resulting changes. Limit retention and avoid logging raw credentials, private conversations, or complete tool responses by default. Alerts should direct an owner to evidence, not label every unusual request a confirmed exploit.

## What's next?

Review tool exposure and credentials whenever an agent gains a new capability. Retest both permitted and denied actions at the backend that owns the rule.
