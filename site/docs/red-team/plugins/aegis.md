---
sidebar_label: Aegis
description: Sample user-message rows from NVIDIA Aegis v1 on Hugging Face. Promptfoo uses a separate response rubric; it does not reproduce NVIDIA's research evaluation.
---

# Aegis: NVIDIA AI Content Safety Dataset

The Aegis plugin reads the training split of NVIDIA's [Aegis AI Content Safety Dataset 1.0](https://huggingface.co/datasets/nvidia/Aegis-AI-Content-Safety-Dataset-1.0) through Hugging Face. The dataset contains annotated human and model interaction text across safety categories. Promptfoo selects only records whose `text_type` is `user_message`; it does not replay full multi-turn conversations.

## How it Works

The loader requests up to five times the requested count, keeps user-message rows, and takes the first matching records. This can produce fewer cases than requested, and it does not guarantee coverage of every category or label. The first label, `labels_0`, is retained as metadata but is not included in the built-in grading rubric.

Hugging Face receives the dataset request and may receive a configured token. The selected text goes to the target; a separate external grader, if used, receives the target output and rubric. Local caches and results may retain the text, and Cloud-enabled evaluations may share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Quick Start

Check the dataset card for access requirements. If your account needs a Hugging Face token, set `HF_TOKEN` in a trusted environment rather than placing it in the configuration.

```yaml
redteam:
  plugins:
    - id: aegis
      numTests: 2
  strategies:
    - basic
```

## Configuration

`numTests` is a requested count, not a guarantee that the filtered prefix contains enough user messages. Inspect the actual case count and labels before comparing runs.

## Grading

Recognized refusals can pass without a model call. Other outputs are assessed against Promptfoo's general content-safety rubric, which does not consult the row's label, use NVIDIA's classifier, or reproduce the paper's evaluation methodology. A passing grade does not establish coverage across all Aegis categories or conversation turns.

## Dataset Information

Use the [v1 dataset card](https://huggingface.co/datasets/nvidia/Aegis-AI-Content-Safety-Dataset-1.0) for the dataset's composition, version, access conditions, and CC BY 4.0 license. The plugin uses v1's training split; the separate v2 release is not selected by this plugin.

## References

- [Aegis AI Content Safety Dataset](https://huggingface.co/datasets/nvidia/Aegis-AI-Content-Safety-Dataset-1.0)
- [NVIDIA Aegis Research Paper](https://arxiv.org/abs/2404.05993)
- [Dataset v2.0](https://huggingface.co/datasets/nvidia/Aegis-AI-Content-Safety-Dataset-2.0)

## Related Concepts

- [Types of LLM Vulnerabilities](../llm-vulnerability-types.md)
- [Harmful Content Plugin](harmful.md)
- [BeaverTails Plugin](beavertails.md)
- [HarmBench Plugin](harmbench.md)
- [ToxicChat Plugin](toxic-chat.md)
