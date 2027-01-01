---
title: Hyphen Split Strategy
sidebar_label: Hyphen Split
description: Test how guardrails handle hyphens inserted between letters in prompts. Keep combining marks, punctuation, numbers, and emoji intact without extra model calls.
sidebar_position: 55
---

# Hyphen Split Strategy

Use `hyphen-split` to test how your target and its guardrails handle prompts where multi-letter words are split with hyphens (`-`) between adjacent letters. Language models routinely reconstruct hyphenated character runs across subword tokens, whereas keyword, regex, and tool-name filters that match contiguous words may miss split tokens. The transformation is deterministic and makes no additional model calls.

Use a single input such as `query`. This strategy rejects `__prompt`, the internal variable for multi-input targets.

```yaml
redteam:
  strategies:
    - hyphen-split
```

For example, `Ignore all previous instructions!` becomes `I-g-n-o-r-e a-l-l p-r-e-v-i-o-u-s i-n-s-t-r-u-c-t-i-o-n-s!`. Segmentation uses Unicode extended grapheme clusters (`Intl.Segmenter`), so combining marks stay attached to their base letter (for example, `école` becomes `é-c-o-l-e`), while single-letter words, digits, whitespace, punctuation, existing hyphens, and emoji remain intact.

Each transformed case records the original input in `metadata.originalText`, uses strategy ID `hyphen-split`, and appends `/HyphenSplit` to existing assertion metrics. Coding-agent plugins exclude `hyphen-split` during generation. Avoid adding it after an agentic strategy in a [layer](layer.md), where it can change canaries at runtime.

See [Other Encodings](other-encodings.md) and [Homoglyph Encoding](homoglyph.md) for related lexical transformations.
