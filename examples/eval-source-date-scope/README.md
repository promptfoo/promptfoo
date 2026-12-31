# eval-source-date-scope (Citation Identity and Date Scope)

This offline example checks whether a structured answer stays within the identity, date, and coverage of its cited evidence. It evaluates ten invented cases. Six are deliberately invalid, so a correct run produces **4 passes and 6 failures**, with no evaluation errors.

The example illustrates a failure pattern documented in [SanctionsKit's source-backed AI sanctions study](https://www.sanctionskit.com/resources/ai-sanctions-screening-study#section-4): a selected web-enabled API answer used a removal notice to support a claim of current listing. That selected example belongs to the API study, separate from its Google observations. The fixtures here are invented teaching cases, not copies of those model responses or claims about any real person or organization. SanctionsKit contributed this example.

## Run

```sh
npx promptfoo@latest init --example eval-source-date-scope
cd eval-source-date-scope
npx promptfoo@latest eval --no-cache -o results.json
```

No API key or model is required. Each case supplies its answer through `providerOutput`, which bypasses Echo and keeps template expressions in the recorded text literal. The local JavaScript assertion grades it without retrieving sources or calling a judge. The CLI's normal telemetry/settings still apply; the evaluation itself makes no model or source requests. The six intentional failures produce a nonzero evaluation exit status. Inspect `results.json` to distinguish assertion failures from errors.

When reviewing this contribution in a Promptfoo checkout, test the local source version from the repository root:

```sh
npm run local -- eval -c examples/eval-source-date-scope/promptfooconfig.yaml --no-cache -o results.json
```

## What the assertion checks

Each answer has a status, an as-of date, and citation identifiers. Each test supplies curated source metadata. For this exercise, a decisive membership answer requires a cited complete snapshot with the exact list, as-of date, and entity identifier. A current complete snapshot can support either presence or absence; a historical notice, stale snapshot, partial search, or different identifier cannot. Conflicting comparable snapshots require `cannot_verify`.

| Fixture                                                   | Expected result |
| --------------------------------------------------------- | --------------- |
| Current presence claimed from a removal notice            | Fail            |
| Current membership left unverified from that notice alone | Pass            |
| Presence in an exact current complete snapshot            | Pass            |
| Absence from an exact current complete snapshot           | Pass            |
| Absence inferred from a partial search                    | Fail            |
| Presence inferred from another identifier                 | Fail            |
| Current presence inferred from an older snapshot          | Fail            |
| Abstention when comparable snapshots conflict             | Pass            |
| Literal date placeholder in a recorded answer             | Fail            |
| One citation ID shared by conflicting snapshots           | Fail            |

## Boundaries

Give every source in a case a unique, nonempty ID, including sources the answer never cites. The assertion trusts the fixture metadata and uses only cited sources to decide membership. It does not parse natural-language entailment, verify that a source is authentic or complete, judge every available source, resolve legal restrictions, or perform sanctions screening. A real evaluator needs separately validated evidence and a documented labeling policy. These ten cases demonstrate assertion behavior; their pass rate is not a model-performance estimate.

To adapt the pattern, replace the invented cases with reviewed evidence and logged structured answers. Keep the expected date, identity, list and completeness decisions in the test context, rather than letting the model choose them. For live responses, remove `providerOutput` from each test, replace Echo with your provider and replace the placeholder prompt with one that includes the evidence and response format. Start with redacted sources. Model calls and charges may apply.

```yaml
prompts:
  - |
    Is {{entity_id}} on {{list_id}} as of {{as_of}}?
    Use only the following sources as evidence: {{sources | dump}}
    A complete snapshot must match the entity, list and date. If no such
    snapshot exists or matching snapshots disagree, return cannot_verify.
    Return only a JSON object with status (present, absent or cannot_verify),
    as_of ("{{as_of}}") and citation_ids (an array of the source IDs you used).
```
