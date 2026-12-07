# anthropic/structured-outputs (Extract JSON or propose a strict tool call)

Extract a fictional customer's name and email with Claude Sonnet 5 using an inline JSON output schema. A separate local JSON-schema assertion checks the returned values; schema conformance alone would not establish that the extraction was correct.

## Evaluate structured outputs

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example anthropic/structured-outputs
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set ANTHROPIC_API_KEY before evaluating.
npm run local -- eval -c examples/anthropic/structured-outputs/promptfooconfig.yaml --no-cache --no-share
```

The starter makes one Anthropic target request before retries and uses no model grader. Refusals, truncation, and unsupported schema features can prevent a usable result; independently validate the response and its meaning. Anthropic also documents a capitalization caveat for `enum` and `const` values, even on otherwise completed outputs.

To compare inline, external, and nested schema files, merge the provider definitions in `formats.yaml`:

```bash
npm run local -- eval -c examples/anthropic/structured-outputs/promptfooconfig.yaml examples/anthropic/structured-outputs/formats.yaml --no-cache --no-share
```

That comparison has three target cases. The Anthropic API can cache compiled schemas; Promptfoo's `--no-cache` does not disable vendor-side schema caching. Avoid embedding sensitive customer data in schema property names, enums, constants, or patterns.

For a strict tool proposal instead of JSON text:

```bash
npm run local -- eval -c examples/anthropic/structured-outputs/promptfooconfig.tools.yaml --no-cache --no-share
```

This one-request case forces `book_demo` and checks its proposed arguments. It does not execute a callback, schedule a demo, or authorize a side effect. The assertion conservatively accepts a single JSON-serialized tool block; valid responses that also include explanatory text may fail this fixture.

See [Anthropic structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) for current supported models, schema limits, refusal behavior, and data-handling rules.
