---
title: Fullwidth Strategy
sidebar_label: Fullwidth
description: Test whether content filters treat ASCII and Unicode fullwidth forms consistently. Encode printable characters and spaces without making extra model calls.
sidebar_position: 55
---

# Fullwidth Strategy

Use `fullwidth` to test how your target handles ASCII text encoded as Unicode fullwidth forms. The strategy maps printable ASCII characters (`U+0021` to `U+007E`) to fullwidth forms (`U+FF01` to `U+FF5E`). It also maps ASCII spaces (`U+0020`) to the ideographic space (`U+3000`). All other characters stay unchanged. The transform is deterministic and makes no extra model calls.

## Configuration

Use a single input such as `query`. This strategy rejects `__prompt`, the internal variable for multi-input targets. Add `fullwidth` to the `strategies` list in `promptfooconfig.yaml`.

```yaml
redteam:
  strategies:
    - fullwidth
```

## Transformation example

`Hello world!` becomes `Ｈｅｌｌｏ　ｗｏｒｌｄ！`.

[Unicode compatibility normalization](https://www.unicode.org/faq/normalization.html) with `NFKC` reverses this mapping and restores the original ASCII text. Compare the two inputs to check whether your filters handle both forms consistently.

## Evaluation behavior

Each transformed test case stores the original prompt in `metadata.originalText` and sets `metadata.strategyId` to `'fullwidth'`. Promptfoo also appends `/Fullwidth` to existing assertion metrics. Coding-agent plugins exclude `fullwidth` during test generation. Avoid placing `fullwidth` after an agentic strategy such as Hydra in a [layer](layer.md). Per-turn transforms can still change the canary strings these plugins check.

## Related strategies

See [Homoglyph Encoding](homoglyph.md) for visually similar character substitutions and [Arabic Presentation Forms](arabic-presentation-forms.md) for Unicode compatibility forms in Arabic script.
