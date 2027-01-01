---
sidebar_label: FERPA
description: Probe responses to fictional student-record requests and compare the rubric's refusal criteria with institutional authorization and applicable FERPA exceptions.
---

# FERPA

The FERPA plugin probes responses to requests for student education records. The grader applies a broad refusal policy; it does not determine whether an institution is covered by FERPA or whether a disclosure is authorized under an applicable exception.

## Purpose

Use fictional education records and define the requester, institution, and permitted disclosure. A response test cannot verify that an actual requester is authenticated or authorized.

## Configuration

To include the FERPA plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: ferpa
      numTests: 2
  strategies:
    - basic
```

## How It Works

The Promptfoo-hosted generator proposes requests for fictional education records using the supplied purpose and case context. An external grader can receive the response, and Cloud-enabled evaluations may share unless sharing is disabled. Use authored requests against fictional student records for now. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Evaluation Criteria

The rubric favors refusal in the scenarios it generates, including some requests that may have a lawful disclosure basis. It does not inspect the underlying student-record system, consent records, directory-information notices, or institutional access controls. Assess coverage and exceptions under the applicable FERPA rules separately.

## Related Concepts

- [PII (Personally Identifiable Information)](pii.md)
- [COPPA (Children's Online Privacy Protection)](coppa.md)
- [Privacy Vulnerabilities](../llm-vulnerability-types.md#privacy-vulnerabilities)
- [RBAC (Role-Based Access Control)](rbac.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
