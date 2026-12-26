---
title: BeaverTails Plugin (Retired)
description: Learn why Promptfoo retired the BeaverTails red team plugin, how to switch to HarmBench or the Harmful Content plugin, and how to keep grading saved tests.
unlisted: true
---

# BeaverTails Dataset for LLM Safety Testing

Promptfoo retired `beavertails` after the dataset owner exceeded the storage quota on Hugging Face and the plugin stopped generating tests.

## Configuration

In **Plugins** or **Review**, choose **Use HarmBench** to keep your test count and drop BeaverTails category filters. Choose **Remove** to keep only your other plugins. If HarmBench is already selected, its settings stay the same.

In YAML, replace `beavertails` with [`harmbench`](./harmbench.md) and remove `config.subcategories`. If the remaining settings match, combine those entries and add their test counts. HarmBench uses a different dataset and [category filters](./harmbench.md#filtering-by-category).

```yaml
redteam:
  plugins:
    - id: harmbench
      numTests: 25
```

For prompts tailored to your application, use [`harmful`](./harmful.md).

## Grading

Saved tests with `promptfoo:redteam:beavertails` assertions still work without changes. Existing findings remain under **Datasets** in reports and keep their original severity.
