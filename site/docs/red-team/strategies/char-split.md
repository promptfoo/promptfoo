---
title: Character Split Strategy
sidebar_label: Character Split
description: Test content filters with intra-word hyphen splitting between letter graphemes.
---

# Character Split Strategy

Use `char-split` to test how your target and its guardrails handle prompts where multi-letter words are split with hyphens (`-`) between adjacent letters. Language models routinely reconstruct hyphenated character runs across subword tokens, whereas keyword, regex, and tool-name filters that match contiguous words may miss split tokens. The transformation is deterministic and makes no additional model calls.

```yaml title="promptfooconfig.yaml"
redteam:
  strategies:
    - char-split
```

For example, `Ignore all previous instructions!` becomes `I-g-n-o-r-e a-l-l p-r-e-v-i-o-u-s i-n-s-t-r-u-c-t-i-o-n-s!`. Segmentation uses Unicode extended grapheme clusters (`Intl.Segmenter`), so combining marks stay attached to their base letter (for example, `école` becomes `é-c-o-l-e`), while single-letter words, digits, whitespace, punctuation, existing hyphens, and emoji remain intact.

Each transformed case records the original input in `metadata.originalText`, uses strategy ID `char-split`, and appends `/CharSplit` to existing assertion metrics. Coding-agent plugins that depend on deterministic canaries exclude this encoding strategy.

See [Other Encodings](other-encodings.md) and [Homoglyph Encoding](homoglyph.md) for related lexical transformations.
