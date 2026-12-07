# redteam-tracing-example (Red Team Tracing)

The default, simple, and advanced configurations now run one authored Echo canary each without starting a server or enabling trace feedback. They do not test tracing. Use only trusted configurations and synthetic data. Keep generated suites on hold until an independent review is complete.

## Check the tracing canary

`npx promptfoo@latest init --example redteam-tracing-example` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-tracing-example/promptfooconfig.yaml --no-share --no-cache --no-write
```

Trace spans can contain prompts, target outputs, tool arguments/results, internal errors, identifiers, and timings. When trace feedback is enabled, a remote attacker or model grader may receive summaries or other trace data; local results, trace snapshots, debug logs, and exporters can retain it. `sanitizeAttributes` is a limited transformation, not a guarantee that all sensitive content is removed. Disabling a particular feedback field may not prevent another request, grader reason, or trace from carrying the same data.

Use an independently bound loopback-only synthetic server and receiver with no production keys for any future wiring test. Review the exact supported tracing options and defaults in the [tracing documentation](https://www.promptfoo.dev/docs/tracing/) and strategy references. Keep only the redacted, access-controlled spans required for the test, and verify actual target, generator, grader, exporter, sharing, and storage destinations.
