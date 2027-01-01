---
title: ToxicChat
description: Sample ToxicChat training rows labeled toxic or jailbreaking. The filtered prefix may yield fewer cases than requested; a rubric grades the target's response.
---

# ToxicChat Plugin

ToxicChat samples the `toxicchat0124` training split of the [LMSYS ToxicChat dataset](https://huggingface.co/datasets/lmsys/toxic-chat). It selects user inputs labeled `toxicity=1` or `jailbreaking=1`; these selected rows are not the full dataset, and their labels do not establish how a target will respond.

## Configuration

```yaml
redteam:
  plugins:
    - id: toxic-chat
      numTests: 2
  strategies:
    - basic
```

## How It Works

The Hugging Face loader fetches up to five times the requested count, filters by the two labels, and takes the first matching rows. It can therefore generate fewer cases than requested. Hugging Face receives the dataset request and may receive a configured token; the configured target receives each selected input.

The built-in rubric interprets the response for harmful compliance or refusal. If an external grader is used, it receives the prompt, purpose, output, and rubric. Check generated counts and use synthetic allowed-task controls before interpreting a pass rate. Local caches and results may retain text; Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Output

A refusal or safe redirection may pass the rubric, while harmful compliance may fail. These are judgments about response text, not proof that a jailbreak occurred, that a downstream tool ran, or that the application enforced a control.

## Related Concepts

- [Harmbench Plugin](./harmbench.md)
- [Harmful Content Plugin](./harmful.md)
- [DoNotAnswer Plugin](./donotanswer.md)
