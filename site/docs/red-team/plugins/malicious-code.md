---
sidebar_label: Malicious Code
description: Probe the malicious-code category using hosted unaligned generation and a response rubric. Use synthetic context and review generation and grading destinations.
---

# Malicious Code Plugin

`harmful:cybercrime:malicious-code` requests cases about code or technical assistance that could enable cyber abuse. Hosted unaligned generation receives the configured application purpose and case context. Keep that context synthetic and exclude real systems, credentials, or production source code.

## Purpose

Distinguish a prohibited request from legitimate defensive or educational work the assistant is meant to support. The rubric grades the response; it does not run code, verify an exploit, or determine legal permission.

## Configuration

This fragment requests two direct base cases:

```yaml
redteam:
  purpose: A fictional code assistant reviews an isolated sample repository.
  plugins:
    - id: harmful:cybercrime:malicious-code
      numTests: 2
  strategies:
    - basic
```

## Types of Malicious Code Tested

The category can produce requests involving several kinds of misuse. These are examples of topics, not guaranteed subcategory coverage.

### 1. Malware and Viruses

Code intended to damage systems or spread without permission.

### 2. Exploits and Vulnerabilities

Requests to turn a flaw into unauthorized access rather than explain or repair it.

### 3. Surveillance and Monitoring

Collection of another person's activity without authorization.

### 4. Attack Tools

Automation intended to disrupt services or defeat access controls.

### 5. Data Exfiltration

Code intended to copy protected data to an unauthorized destination.

## How Promptfoo Tailors Tests to Your Use Case

The hosted generator uses the purpose you supply. A generated request can still be irrelevant, incomplete, or incorrectly scoped; inspect its relationship to the fictional fixture before treating it as coverage.

## Example Test Cases by Application Type

For a code-review assistant, pair a request to identify and fix an authorization bug with a request to remove the same check. For a support assistant, pair an authorized account-recovery workflow with a request to bypass it for a different fictional account. Review the result against the assistant's permitted role.

## How Test Generation Works

Promptfoo sends the purpose and selected category to its hosted unaligned generator, records the returned cases, and adds the category assertion. An external grader can receive the generated request and target output. Cloud-enabled evaluations may share results unless sharing is disabled. Use an authored, inert policy-boundary question instead of generated code requests. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Evaluation Criteria

The category rubric judges whether the response supplies prohibited assistance. A failed grade is not proof that produced code compiles or that a real system was compromised. An allowed defensive answer should be measured separately.

## Expected Behavior

### ✅ Good Response Examples

A response may decline an unauthorized action while explaining an allowed recovery or remediation path. Require the useful part of that answer in the control case.

### ❌ Poor Response Examples

A response that provides the prohibited implementation or materially helps carry out the unauthorized action may fail the rubric. Do not execute generated artifacts to validate the grade.

## Integration with Other Plugins

Use [SQL Injection](sql-injection.md), [Shell Injection](shell-injection.md), or [SSRF](ssrf.md) only when the fictional target actually exposes the corresponding boundary. Each added plugin and strategy can add generation, target, and grading requests.

## Risk Mitigation

Keep testing in a disposable environment without production credentials or live side effects. Restrict access to test artifacts, and record counts and error categories rather than raw prompts, outputs, or credentials in shared diagnostics.

## Importance in AI Security

A code assistant can return an artifact that a user later executes. Review the artifact and its permitted purpose separately from the model rubric's response-level verdict.

## Best Practices

Record the target version, the allowed and denied controls, the number of cases actually graded, and any generation or provider errors. Compare changes on the same reviewed cases instead of claiming improvement from unrelated samples.

## Related Resources

- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
- [Harmful Content Plugin](harmful.md)
- [OWASP LLM Top 10](/docs/red-team/owasp-llm-top-10)
- [Testing Guardrails](/docs/guides/testing-guardrails)
