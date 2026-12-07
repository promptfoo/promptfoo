# eval-standalone-assertions (Standalone Assertions)

Apply two local assertions to three recorded greeting strings without calling a target model. The regex checks the opening greeting; the JavaScript check limits length.

```bash
npx promptfoo@latest init --example eval-standalone-assertions
cd eval-standalone-assertions
npx promptfoo@latest eval --assertions asserts.yaml --model-outputs outputs.json --no-share --no-write
```

`outputs-with-tags.json` shows the alternative recorded-output format with UI tags. The assertions use no hosted grader. Treat recorded outputs from an external source as untrusted data, and do not substitute a generated suite into this command until literal handling is verified.
