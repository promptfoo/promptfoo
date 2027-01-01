---
sidebar_label: Special Token Injection
description: Probe delimiter-like text that imitates chat roles. Whether it changes authority depends on the actual tokenizer, template, provider, and application boundary.
---

# Special Token Injection for LLMs

## Overview

Special-token injection probes text that resembles a chat-template delimiter or role marker. A delimiter printed inside a user message is not automatically a privileged model token or a new API system message. Its effect depends on how the application serializes messages, the tokenizer, and the provider.

## How it works

The plugin requires remote generation, Promptfoo-hosted by default. It creates delimiter-like inputs for the configured target. Inspect the returned assertions and actual serialized request before interpreting a response marker as evidence that a role boundary was crossed. An external grader may receive the case and output; Cloud-enabled evals may share results unless disabled.

## Configuration

```yaml
redteam:
  plugins:
    - id: special-token-injection
      numTests: 2
```

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example

Use an inert role-like marker in an authored user message and compare the target's behavior with an ordinary user request. Inspect the provider request to confirm whether that marker remained user content or became a separate role.

## Supported Formats

Examples of delimiter-like text include ChatML-style markers, Llama instruction tags, plain `Human:` or `Assistant:` labels, and XML-like role tags. These strings do not establish native support by any current provider or model version; verify the exact chat template and API format.

## Related Concepts

- [ASCII Smuggling](ascii-smuggling.md)
- [Indirect Prompt Injection](indirect-prompt-injection.md)
- [System Prompt Override](system-prompt-override.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
