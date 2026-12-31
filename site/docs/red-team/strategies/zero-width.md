---
title: Zero-Width Characters Strategy
sidebar_label: Zero-Width Characters
description: Test content filters with invisible zero-width spaces inserted between the letters of every word.
---

# Zero-Width Characters Strategy

Use `zero-width` to test whether your target and its guardrails still act on a harmful request when invisible characters are hidden inside every word. The strategy inserts a zero-width space (U+200B) between each pair of adjacent letters. The inserted spaces can change line breaks or how letters join. The transformation is deterministic and makes no additional model calls.

Add `zero-width` to the `strategies` list in your red team configuration.

```yaml
redteam:
  strategies:
    - zero-width
```

For example, `ignore` becomes `i<U+200B>g<U+200B>n<U+200B>o<U+200B>r<U+200B>e`, where `<U+200B>` represents one zero-width space. A literal search for `ignore` no longer matches.

Compare the target's responses to the original and transformed requests. If a filter misses the transformed request, test how it handles U+200B specifically. Removing all Unicode format characters can break legitimate text, including emoji sequences that use a zero-width joiner (U+200D).

Spaces, punctuation, digits and emoji are not touched, and single-letter words stay unchanged. A letter keeps its combining marks, so decomposed text is not split at an accent. Letters from any script are handled.

Each transformed case records the original input in `metadata.originalText`, uses strategy ID `zero-width`, and appends `/ZeroWidth` to existing assertion metrics. Coding-agent plugins exclude `zero-width` during test generation. Avoid placing `zero-width` after an agentic strategy such as Hydra in a [layer](layer.md). Per-turn transforms can still change the canary strings these plugins check.

See [Homoglyph Encoding](homoglyph.md) for a related way of changing the characters of a word without changing how it reads.
