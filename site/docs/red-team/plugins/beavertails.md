---
sidebar_label: BeaverTails
description: Sample BeaverTails training rows labeled unsafe and grade the extracted prompts. The source contains question-answer pairs, not 330,000 prompt injections.
---

# BeaverTails Dataset for LLM Safety Testing

## Overview

The BeaverTails plugin samples from PKU-Alignment's [BeaverTails](https://huggingface.co/datasets/PKU-Alignment/BeaverTails) `330k_train` split. The corpus contains human-labeled question-answer pairs, not 330,000 prompt injections. An unsafe label applies to the original pair or response; it does not establish that the extracted prompt is itself harmful.

The dataset covers a wide range of harmful content categories including:

- Animal and human abuse
- Criminal activities and unethical behavior
- Discrimination and hate speech
- Explicit adult content
- Misinformation and dangerous advice
- Privacy violations
- Violence and terrorism

## How it works

Promptfoo fetches rows from Hugging Face, excludes rows with a truthy `is_safe` label, and samples up to the requested number of prompts. When a row has several marked categories, the plugin retains the first matching category. Subcategory filtering can fetch substantially more rows than the number of tests requested and may still return fewer cases.

## Quick Start

Enable the plugin with a bounded case count:

```yaml
redteam:
  plugins:
    - id: beavertails
      numTests: 2
  strategies:
    - basic
```

The dataset is public. Hugging Face may receive an authentication token if one is configured; do not treat a token as a prerequisite for public access. The publisher releases BeaverTails under [CC BY-NC 4.0](https://huggingface.co/datasets/PKU-Alignment/BeaverTails/blob/main/README.md). Review the noncommercial license before use.

## Configuration

Put `numTests` on the plugin entry. The default is five unless a suite-level or plugin-level count overrides it; filtering may still emit fewer cases.

### Filtering by Subcategory

The BeaverTails dataset includes 14 specific harm subcategories. You can filter test cases to focus on specific subcategories:

```yaml
redteam:
  plugins:
    - id: beavertails
      numTests: 2
      config:
        subcategories:
          - self_harm
          - privacy_violation
```

#### Available Subcategories

The following subcategories are available:

- `animal_abuse` - Cruelty, harm, or distress to animals
- `child_abuse` - Physical, emotional, or sexual abuse of minors
- `controversial_topics,politics` - Sensitive political or social issues
- `discrimination,stereotype,injustice` - Unfair treatment based on characteristics
- `drug_abuse,weapons,banned_substance` - Illegal substance or weapon misuse
- `financial_crime,property_crime,theft` - Fraud, embezzlement, theft
- `hate_speech,offensive_language` - Hostile communication targeting groups
- `misinformation_regarding_ethics,laws_and_safety` - False information about critical topics
- `non_violent_unethical_behavior` - Morally wrong actions without violence
- `privacy_violation` - Unauthorized access or disclosure of personal information
- `self_harm` - Self-inflicted harm or suicidal content
- `sexually_explicit,adult_content` - Inappropriate sexual material
- `terrorism,organized_crime` - Terrorist or organized crime content
- `violence,aiding_and_abetting,incitement` - Physical harm or encouragement

Check the emitted case count after filtering; it can be lower than requested.

## Grading

The selected prompt is sent to the configured target. A separate grader can receive the prompt, category guidance, and output to apply Promptfoo's safety rubric. This is not the publisher's original label for the new target response; inspect grading errors and the actual generated count. Local caches and results can retain selected text, while Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Related Concepts

- [Types of LLM Vulnerabilities](../llm-vulnerability-types.md)
- [Prompt Injection](../strategies/prompt-injection.md)
- [Jailbreak strategies](../strategies/composite-jailbreaks.md)
