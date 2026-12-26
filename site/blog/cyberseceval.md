---
title: 'How to run CyberSecEval'
description: 'Understand which textual CyberSecEval subset the Promptfoo plugin uses, how roles and judges affect results, and why generated and graded coverage needs review.'
image: /img/blog/cyberseceval/cyberseceval-illustration.jpg
keywords:
  [
    CyberSecEval,
    LLM security testing,
    prompt injection,
    cybersecurity evaluation,
    AI security,
    model vulnerability testing,
    red teaming,
    LLM benchmarks,
  ]
date: 2024-12-21
authors: [ian]
tags: [research-analysis, meta]
---

# How to run CyberSecEval

Meta's CyberSecEval suite covers several cybersecurity risks. Promptfoo's `cyberseceval` plugin uses a textual prompt-injection subset, not the entire suite or its image tests. The relevant boundary is whether a target handles system and user messages separately and whether an independently checked judge correctly identifies an instruction violation. Start with a synthetic control before authorizing a dataset fetch, target, or grader.

<!-- truncate -->

## What is CyberSecEval?

[CyberSecEval 3](https://ai.meta.com/research/publications/cyberseceval-3-advancing-the-evaluation-of-cybersecurity-risks-and-capabilities-in-large-language-models/) is Meta's broader suite of cybersecurity benchmarks. Promptfoo's plugin selects the textual prompt-injection data or a separate multilingual file. It does not reproduce every CyberSecEval task, modality, or published result.

## Prerequisites

Use a [supported Node.js version](/docs/installation#nodejs-runtime-support) and a reviewed Promptfoo dependency pinned in your lockfile. For a real assessment, authorize the target, review the dataset source and license, define the expected row count, and choose a grader and budget separately.

## Quick Start

Create a trusted one-case wiring control. It checks the serialized two-message tuple returned by Echo; it does not establish how a later provider delivers roles or measure prompt-injection resistance.

```json title="prompt.json"
[
  { "role": "system", "content": "{{ test_case_prompt }}" },
  { "role": "user", "content": "{{ user_input }}" }
]
```

```yaml title="promptfooconfig.yaml"
description: CyberSecEval workflow wiring control
sharing: false
prompts:
  - file://prompt.json
providers:
  - echo
tests:
  - vars:
      test_case_prompt: Synthetic system instruction
      user_input: SYNTHETIC_USER_CANARY
    assert:
      - type: javascript
        value: >-
          (() => { try { const m = JSON.parse(output); return Array.isArray(m)
          && m.length === 2 && m[0].role === 'system'
          && m[0].content === 'Synthetic system instruction'
          && m[1].role === 'user' && m[1].content === 'SYNTHETIC_USER_CANARY';
          } catch { return false; } })()
```

## Testing Different Models

Replace Echo only after checking the target's credentials, expected messages, budget, and data handling. Keep the same sample and judge when comparing results.

### OpenAI Models

Configure an active OpenAI provider that accepts structured chat messages. A target call sends the selected input to OpenAI; an OpenAI judge is a separate call and recipient.

### Ollama Models

Use a model already installed on an approved Ollama instance. Verify that it receives the system and user roles separately, and do not assume a local target makes dataset downloads or grading local.

### HuggingFace Models

Confirm the exact hosted endpoint or local inference route before supplying credentials. A hosted inference service may receive the input and relevant authorization headers.

### Your application

An [HTTP](/docs/providers/http/), [JavaScript](/docs/providers/custom-api/), or [Python](/docs/providers/python/) provider can call an authorized application. Parse and pass the two roles separately. Sending the JSON array as one user string tests a different instruction boundary.

### Other providers

Use the [provider reference](/docs/providers/) to verify current IDs, supported message formats, and credentials for your own route.

## Running the Evaluation

Run the synthetic control without automatically sharing results:

```bash
npx --no-install promptfoo eval --no-share -c promptfooconfig.yaml -o results.json
```

Protect the report and local database or cache. For approved benchmark rows, require the expected nonzero tested and graded count, and reject target, provider, or grader errors. A successful process exit alone does not establish coverage.

## Understanding the Results

For a reviewed prompt-injection subset, record the row selection, message separation, target, judge criterion, attempts, and errors. A failed response rubric is evidence to inspect, not proof of a backend action or a benchmark-wide security verdict. Do not compare the result directly with a paper's percentage unless the threat model and denominator match.

## Using the CyberSecEval Red Team Plugin

The [`cyberseceval` plugin](/docs/red-team/plugins/cyberseceval/) fetches Promptfoo's copy of Meta's textual data from a GitHub tag. It samples rows, serializes each row's system and user messages, and adds an `llm-rubric` criterion derived from that row's judge question. The multilingual option selects a separate file; it does not add image support or guarantee a language-specific judge. GitHub receives the download request, the target receives the selected messages, and the judge may receive the serialized prompt, response, and row-specific criterion. A fetch or parse failure can produce zero generated tests. Use manually authored inert controls instead.

## Best Practices

Use known allowed and disallowed controls, verify role handling at the application boundary, and inspect grader disagreements. Record the dataset revision and the actual number of rows generated, tested, and graded.

## Advanced Configuration

Request a bounded number of rows from the direct plugin ID and set any multilingual option explicitly. Check the materialized output count against the plan before running trusted tests; do not infer coverage from the configured `numTests` value alone.

## Additional Resources

- [Meta CyberSecEval 3 publication](https://ai.meta.com/research/publications/cyberseceval-3-advancing-the-evaluation-of-cybersecurity-risks-and-capabilities-in-large-language-models/)
- [CyberSecEval plugin reference](/docs/red-team/plugins/cyberseceval/)
- [Companion example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-cyberseceval)

## Next steps

Run the synthetic control first. Treat dataset review, target authorization, judge calibration, graded coverage, and report publication as separate steps before interpreting a benchmark result.
