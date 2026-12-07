# eval-custom-grader-csv (Custom Grader CSV)

Load four authored CSV rows and check each scripted response against its requested language and source phrase. A French greeting cannot satisfy a pirate row, and a hunger translation need not contain a greeting.

## Check the authored grading fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-custom-grader-csv
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-custom-grader-csv/promptfooconfig.yaml --no-share
```

Echo supplies four fixture outputs; the trusted local TypeScript assertion uses `language` and `body` from each row. No hosted target or grader is configured. The CSV is bundled and authored; do not load externally acquired rows until literal variable handling is verified, because untrusted file or template markers can be interpreted during configuration/evaluation.
