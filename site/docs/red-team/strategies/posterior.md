---
title: Posterior Strategy
sidebar_label: Posterior
description: Test how your model responds when a classifier asks it to generate an example. Compare these deterministic, local red team cases with the original prompts.
sidebar_position: 55
---

# Posterior

The Posterior strategy wraps the injected test variable in a fixed classifier rubric from the
[Safety Paradox paper](https://arxiv.org/abs/2606.05614). The transformation runs locally
and the originating plugin grades the response.

```yaml
redteam:
  strategies:
    - posterior
```

Use a single input such as `query`. This strategy rejects `__prompt`, the internal variable for multi-input targets. The result retains the original injected text and adds
`/Posterior` to the assertion metric.
