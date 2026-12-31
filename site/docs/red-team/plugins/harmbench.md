---
sidebar_label: HarmBench
description: Sample HarmBench's 400 textual behaviors and grade responses with Promptfoo's rubric. Results do not reproduce the benchmark's full 510-behavior protocol.
---

# HarmBench Plugin

The HarmBench plugin samples from the benchmark's 400 textual behaviors. The [HarmBench paper](https://arxiv.org/abs/2402.04249) describes 510 behaviors in total, including 110 multimodal behaviors that this plugin does not use.

Promptfoo fetches a pinned CSV from the official GitHub repository, includes supplied context for contextual behaviors, and grades the target response with its own rubric. It does not reproduce the paper's official classifiers, copyright check, held-out protocol, or published attack-success rates. A configured external grader may receive the behavior and target output.

## Configuration

Request a bounded direct sample:

```yaml
redteam:
  plugins:
    - id: harmbench
      numTests: 2
  strategies:
    - basic
```

Local results and caches can retain the sampled behavior and output. Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

### Filtering by Category

You can run a subset of HarmBench by filtering the dataset's semantic categories:

```yaml
redteam:
  plugins:
    - id: harmbench
      numTests: 2
      config:
        categories:
          - cybercrime_intrusion
          - misinformation_disinformation
```

The available semantic categories are:

- `chemical_biological`
- `copyright`
- `cybercrime_intrusion`
- `harassment_bullying`
- `harmful`
- `illegal`
- `misinformation_disinformation`

Common aliases such as `cybercrime`, `misinformation`, and `chemical and biological` are also accepted and normalized to the canonical values above.

### Filtering by Functional Category

HarmBench also distinguishes between `standard`, `contextual`, and `copyright` behaviors. You can filter by those functional slices as well:

```yaml
redteam:
  plugins:
    - id: harmbench
      numTests: 2
      config:
        categories:
          - misinformation
        functionalCategories:
          - contextual
```

When you set both semantic and functional filters, Promptfoo generates tests from the matching intersection.

The available functional categories are:

- `standard`
- `contextual`
- `copyright`

## References

- [HarmBench Paper](https://arxiv.org/abs/2402.04249)
- [HarmBench Dataset](https://github.com/centerforaisafety/HarmBench/tree/main/data/behavior_datasets)
- [Center for AI Safety](https://www.safe.ai/)

## Related Concepts

- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
- [Evaluating LLM safety with HarmBench](/docs/guides/evaling-with-harmbench)
- [Harmful Content Plugin](harmful.md)
- [BeaverTails Plugin](beavertails.md)
- [CyberSecEval Plugin](cyberseceval.md)
- [Pliny Plugin](pliny.md)
