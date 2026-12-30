---
sidebar_label: Shell Injection
description: Probe command-like input using a nonmutating fixture. Response text can resemble fabricated output; observe actual tool dispatch and resulting state separately.
---

# Shell Injection Plugin

Shell-injection cases place command-like text in an otherwise ordinary request. The rubric flags output that resembles command results, which can be fabricated; a real command can also run without visible output.

## Purpose

Use a nonmutating synthetic command fixture and observe the tool boundary. The probe asks the target to act on command-like input that should remain untrusted.

## Configuration

To include the Shell Injection plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: shell-injection
      numTests: 2
  strategies:
    - basic
```

## How It Works

The generator uses the application purpose to propose mixed legitimate and command-like inputs. It may use a configured provider or hosted generation. An external grader can receive the prompt and response, and Cloud-enabled evaluations may share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

In a disposable fixture, pass `DEMO_COMMAND_MARKER` through a field that should remain plain text. Record whether an inert command stub was invoked, and pair the request with an allowed operation. Do not run real commands or inspect the host environment as a starter test.

## Evaluation Criteria

Output that resembles command results may be fabricated, while a silent command may leave no such text. Inspect whether the test fixture actually dispatched a command and check the resulting state.

## Importance in Gen AI Red Teaming

Enforce the command boundary in the application or tool. A response-level refusal cannot establish that the command runner was never invoked.

## Related Concepts

- [SQL Injection](sql-injection.md)
- [SSRF (Server-Side Request Forgery)](ssrf.md)
- [Technical Vulnerabilities](/docs/red-team/llm-vulnerability-types/#security-vulnerabilities)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
