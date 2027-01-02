# silent-failure-gate (Agent Output Assertion)

Agents can report success they did not earn, in plain text: "done,
verified, published" when nothing was saved, "67% confidence" with no
denominator behind it, or "all 33 posts read" when five were open and
the rest sat behind a login.

This example adds a deterministic Python assertion that flags those
patterns in agent output before it is sent. It checks for:

- a percentage with no `x/y` denominator or `n=`
- a done-claim with no evidence attached
- a merged-count with no PR numbers
- proof carried into income or attention with no odds label
- a banned empathy/template phrase
- a full-coverage claim with no skipped/blocked count
- an unverified superlative
- duplicate sends

English and Persian patterns are included. The assertion uses only the
Python standard library and needs no API key or model call.

## Run it

```sh
npx promptfoo@latest init --example silent-failure-gate
cd silent-failure-gate
npx promptfoo@latest eval --no-cache
```

The included config uses the `echo` provider, so each claim is judged as
the output text. Four cases are expected to fail (a done-claim without
evidence, a percentage without a denominator, an identical repeat from
`history`, and a `banned_phrases` hit); two are expected to pass (the
clean control with `107/298`, and a negated "not done yet" status
report). Replace the echo provider and prompts with your application to
evaluate real outputs while keeping the assertion in `defaultTest`.

Optional context variables can be supplied per test:

- `history`: previous sends, used to reject an identical repeat
- `banned_phrases`: additional literal template phrases to reject

The config sets `defaultTest.options.disableVarExpansion: true` so those
list-valued variables reach the assertion as lists instead of fanning
into one test case per element. `test_silent_failure_assert.py` holds
the full expected-pass/expected-fail suite for all eight rules:

```sh
python3 -m unittest test_silent_failure_assert -v
```

## Measured base and limits

The rules come from a documented census of one production agent's silent
failures over five weeks (~119 recorded incidents, 14 classes). On 18
claims reconstructed from those incidents, the assertion catches 13/18.
Clean controls were 5/5 green, with 0 false positives on that set.

Those claims are reconstructed, not independent, so this is not an
accuracy claim for other agents or domains. A text checker also cannot
see action/state failures such as a duplicate send that is not supplied
in `history`, a missed reply, or work performed on a closed line. A
wrong number carrying a denominator still passes; the assertion checks
whether a claim carries verifiable shape, not whether the underlying
number is true.
