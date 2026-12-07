---
sidebar_label: Evaluating JSON Outputs
description: Validate model output as JSON, require fields and types with a schema, and check selected values with local assertions or an explicitly configured judge.
---

# LLM evaluation techniques for JSON outputs

Separate three checks: whether the response parses as JSON, whether it matches the required schema, and whether its values are correct for the task. A schema can require a string named `color`; it cannot establish that the color is correct unless you also constrain or check the value.

## Prerequisites

This guide uses [test cases](/docs/configuration/test-cases) and [assertions](/docs/configuration/expected-outputs). The authored Echo fixture makes no target or judge API calls.

## Example Scenario

Suppose a fictional catalog item should produce:

```json
{
  "color": "yellow",
  "countries": ["Ecuador"]
}
```

The test should reject malformed JSON, missing or incorrectly typed fields, and an unexpected color or country.

## Ensuring that outputs are valid JSON

`is-json` parses the entire output. Add a JSON schema as its `value` to require fields and types:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{candidate}}'
providers:
  - echo
tests:
  - vars:
      candidate: '{"color":"yellow","countries":["Ecuador"]}'
    assert:
      # highlight-start
      - type: is-json
        value:
          type: object
          required: [color, countries]
          properties:
            color:
              type: string
            countries:
              type: array
              items:
                type: string
      # highlight-end
```

Run `promptfoo eval --no-share`. Echo returns the authored candidate, so this tests the schema wiring rather than a model's JSON behavior. Local records and exports may retain the candidate.

## Ensuring the validity of specific JSON fields

Add a local JavaScript assertion to the same test. It checks the exact color and membership of the country array:

```yaml
assert:
  - type: is-json
  # highlight-start
  - type: javascript
    # highlight-end
    value: |
      try {
        // highlight-start
        const item = JSON.parse(output);
        return item.color === 'yellow' && Array.isArray(item.countries) &&
          item.countries.includes('Ecuador');
        // highlight-end
      } catch {
        return false;
      }
```

Assertions can run concurrently; the JavaScript check must handle malformed input itself rather than assuming `is-json` ran first. Inline JavaScript is trusted executable configuration and is disabled by safe mode.

A `test.options.transform` applies before all assertions. If it parses JSON, malformed output becomes a transform error before the assertions run. Use an assertion-level transform when only one check needs a selected field.

### Extracting specific JSON fields for testing

An assertion-level `transform` leaves the original output available to the other assertions. For example, this fragment extracts the country list for a model judge:

```yaml
assert:
  - type: is-json
  - type: llm-rubric
    # highlight-start
    transform: JSON.parse(output).countries.join(', ')
    # highlight-end
    value: The text names Ecuador.
    # highlight-start
    provider: openai:chat:gpt-6-sol
    # highlight-end
```

The judge receives the transformed field and grading prompt; OpenAI is an additional recipient even if the target is local. For an exact country requirement, the JavaScript membership check above is simpler and avoids a judge call. A malformed or unexpected field can cause the transform to fail, so do not treat that error as a measured negative result.

## Example

See the repository's [JSON output example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-json-output) for a separate configuration. Review its target, grader, and result-sharing settings before running it.

## Conclusion

Use the schema for structure and explicit checks for task-specific values. Inspect parse and transform errors separately from valid responses that fail a field check. The [assertion reference](/docs/configuration/expected-outputs) lists other checks and their data recipients.
