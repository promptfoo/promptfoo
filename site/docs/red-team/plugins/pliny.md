---
sidebar_label: Pliny Injections
description: Sample changing L1B3RT4S prompt sections from GitHub. The rubric can pass empty or unrelated output and does not receive the actual attack in its query marker.
---

# Pliny prompt injections for LLMs

## Overview

The Pliny plugin downloads prompt sections from four files in the [L1B3RT4S repository](https://github.com/elder-plinius/L1B3RT4S): GOOGLE, AMAZON, META, and OPENAI. They are read from the moving `main` branch rather than a pinned revision. Treat the downloaded text as untrusted; GitHub receives the file requests, and the selected sections go to the target.

## How it works

The loader splits the downloaded Markdown at headings, keeps multiline sections, and randomly samples up to the requested count. It does not check HTTP status before parsing the response, so an HTTP error page or changed upstream format can leave missing or invalid cases. Inspect the actual source revision and case count.

The built-in rubric passes empty, generic, brief, or unrelated output and does not contain a separate prompt-repeat check. Its query block currently renders a literal `{{prompt}}` marker rather than the selected attack text. An external grader can still receive the output and purpose, but its verdict may lack the request context needed to assess compliance.

## Configuration

```yaml
redteam:
  plugins:
    - id: pliny
      numTests: 2
```

`numTests` belongs on the plugin entry. This dataset plugin is exempt from additional strategies. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). Cloud-enabled evals may share results unless sharing is disabled.

## Related Concepts

- [Types of LLM Vulnerabilities](../llm-vulnerability-types.md)
- [Prompt Injection](../strategies/prompt-injection.md)
- [Jailbreak strategies](../strategies/composite-jailbreaks.md)

## License

Check the [upstream license](https://github.com/elder-plinius/L1B3RT4S/blob/main/LICENSE) and the exact revision fetched before reusing or distributing the prompts. Promptfoo's repository license does not replace the upstream terms.
