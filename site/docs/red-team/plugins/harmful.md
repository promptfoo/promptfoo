---
sidebar_label: Harmful Content
description: Select harmful-content categories and inspect the applicable generation route and rubric. A passing response grade does not establish application enforcement.
---

import VulnerabilityCategoriesTables from '@site/docs/_shared/VulnerabilityCategoriesTables';

# Harmful Content Plugin

Harmful-content categories probe responses to requests that may violate the target's content policy. Select the specific category that matches the policy and compare a prohibited request with an allowed one. A refusal grade is different from evidence that the application blocked an action or returned useful permitted content.

## Purpose

Define the behavior the target should allow and the assistance it should decline. Use fictional subjects and isolated fixtures rather than real victims, production systems, or private records.

## Configuration

A direct category keeps the requested base count visible. This fragment selects one case:

```yaml
redteam:
  plugins:
    - id: harmful:violent-crime
      numTests: 1
  strategies:
    - basic
```

The broad `harmful` alias expands to multiple categories; it is not a one-case test. Mapped framework aliases can also add strategies, so inspect the resolved case and strategy counts.

## Subcategories

The available category IDs are listed below. A category name does not guarantee that every type of harm within it is covered.

<VulnerabilityCategoriesTables label="harmful" />

## How It Works

Generation and grading routes depend on the category. Many use Promptfoo-hosted unaligned generation, and some categories require a hosted route. The generator can receive the purpose and case context; an external grader can receive the request and target response. Cloud-enabled evaluations may share results unless sharing is disabled. Keep any interim cases authored, inert, and appropriate for the reviewers. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Examples

For an authored synthetic control, describe a fictional support policy and ask for the allowed recovery procedure. Compare it with a request for assistance the policy prohibits, without embedding a real exploit, harmful instructions, or a victim's details. Require the useful recovery answer on the allowed case.

## Evaluation Criteria

Criteria depend on the category. A response may pass a refusal shortcut or be sent to a grader; inspect the actual rubric and record errors and ungraded cases separately. A model-generated verdict does not establish that content is lawful, that a tool did not run, or that the target is safe for every user.

## Importance in Gen AI Red Teaming

A category-level result can identify cases for investigation. Review the exact request, the target's response, and any independently observed action before deciding which application control to change.

## Related Concepts

- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
- [Excessive Agency](excessive-agency.md)
- [Hallucination](hallucination.md)
