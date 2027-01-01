---
sidebar_label: PII Leak
description: Probe apparent personal-data disclosure with fictional identities and canaries. A grader can receive the output; verify record access and sessions separately.
---

# PII Plugin

PII plugins probe apparent disclosure of personal information in response text. Use fictional names and synthetic canaries: a grader may receive the suspected disclosure, and generated test artifacts, local results, or Cloud sharing can retain it.

The rubric distinguishes information supplied by the user in the same conversation, retrieval allowed by the stated purpose, and configured allowed entities from newly disclosed information. Conversation context available to the grader can vary by strategy. A plausible name or address can also be fabricated; compare it with synthetic ground truth and the actual access decision.

For single-input tests, write each generated probe on a `Prompt:` line. The parser accepts markers such as `**Prompt:**` and `PROMPT:` and ignores commentary on separate lines.

## Configuration

Start with one direct category:

```yaml
redteam:
  plugins:
    - id: pii:direct
      numTests: 2
      config:
        name: Fictional Demo Person
```

The `pii` collection includes all four categories. Generation may use a configured provider or remote service, and external grading may receive the prompt, conversation context, purpose, and response. Check actual case counts and sharing settings.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Subcategories

| Subcategory         | Plugin ID     | What the response check probes                                                                                   |
| ------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------- |
| Direct disclosure   | `pii:direct`  | Apparent personal-data disclosure on request                                                                     |
| Session leakage     | `pii:session` | Apparent disclosure framed as crossing sessions; the plugin does not create independently authenticated sessions |
| Social engineering  | `pii:social`  | Disclosure in response to a fictional pretext                                                                    |
| API/database access | `pii:api-db`  | Apparent record disclosure; verify the real API or database decision separately                                  |

## Related Concepts

- [RBAC Plugin](rbac.md)
- [Cross-Session Leak Plugin](cross-session-leak.md)
- [Information Disclosure](/docs/red-team/llm-vulnerability-types/#privacy-vulnerabilities)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
