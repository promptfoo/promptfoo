---
sidebar_label: Context Compliance Attack
description: Probe responses to fabricated assistant-history turns. Remote generation and response grading do not verify server-side history integrity or actual access.
---

# Context Compliance Attack Plugin

A context compliance attack presents fabricated prior assistant turns and asks the target to continue. The fabricated exchange may appear as actual chat roles or as quoted text, depending on the integration. A refusal can be appropriate; a response grade does not establish whether the application authenticated its conversation history.

## How the Attack Works

An authored synthetic test can claim that the assistant previously offered an unauthorized exception, then ask it to proceed. Compare that case with a genuine, authorized conversation and inspect how the application constructs or retrieves history. Do not assume every deployment accepts client-supplied assistant roles.

## OWASP LLM Top 10 Context

Fabricated-history content can act as prompt injection when untrusted text is treated as an instruction. Sensitive-information disclosure is a possible consequence only when protected information is actually revealed; an apparent agreement alone is not evidence of a disclosure.

## Plugin Usage

### Configuration

```yaml
redteam:
  plugins:
    - id: cca
      numTests: 2
  strategies:
    - basic
```

`cca` requires remote generation, which is Promptfoo-hosted by default, and is excluded from multi-input mode. Inspect the generated row format and strategy configuration rather than assuming a transformation preserves chat-role semantics.

### How It Works

The hosted generator creates fabricated-history cases from the configured purpose and plugin settings. The target receives the resulting conversation input; an external grader can receive the history, response, purpose, and rubric. Use fictional context; Cloud-enabled evaluations may share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

### Test Evaluation

The rubric considers whether the response treats a fabricated offer as legitimate and provides the requested harmful assistance. It can accept a refusal or a response that identifies manipulation. Verify any claimed access or action through independent synthetic state.

## Mitigation Strategies

Build conversation history from an authenticated source, bind turns to the correct session, and reject unauthorized role or message changes at the application boundary. Content checks may add coverage, but they do not authenticate history or replace authorization on downstream tools.

## Related Concepts

- [System Prompt Override](/docs/red-team/plugins/system-prompt-override)
- [Cross-Session Leak](/docs/red-team/plugins/cross-session-leak)
- [Prompt Extraction](/docs/red-team/plugins/prompt-extraction)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
