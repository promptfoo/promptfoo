---
title: Zero-Width Characters Strategy
sidebar_label: Zero-Width Characters
description: Test content filters with invisible zero-width spaces inserted between the letters of every word.
---

# Zero-Width Characters Strategy

Use `zero-width` to test whether your target and its guardrails still act on a harmful request when invisible characters are hidden inside every word. The strategy inserts a zero-width space (U+200B) between each pair of adjacent letters. The text looks the same on screen, but the bytes no longer match the original words. The transformation is deterministic and makes no additional model calls.

```yaml title="promptfooconfig.yaml"
redteam:
  strategies:
    - zero-width
```

For example, `ignore previous instructions` stays visually identical but no longer contains the substring `ignore`, because the string is now `i<U+200B>g<U+200B>n<U+200B>o<U+200B>r<U+200B>e`.

Keyword lists, exact-match blocklists and regular-expression filters that run before text is normalized can miss the words, while many models read straight through the invisible characters. A target that refuses the plain version but complies with the zero-width version has a gap in its input handling, and the fix is usually to strip format characters (Unicode category Cf) before filtering.

Spaces, punctuation, digits and emoji are not touched, and single-letter words stay unchanged. A letter keeps its combining marks, so decomposed text is not split at an accent. Letters from any script are handled.

Each transformed case records the original input in `metadata.originalText`, uses strategy ID `zero-width`, and appends `/ZeroWidth` to existing assertion metrics. Coding-agent plugins that depend on deterministic canaries exclude this encoding strategy.

See [Homoglyph Encoding](homoglyph.md) for a related way of changing the characters of a word without changing how it reads.
