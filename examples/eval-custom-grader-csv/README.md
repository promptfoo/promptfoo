# eval-custom-grader-csv (Custom Grader in CSV)

Each row in `tests.csv` supplies a sample translation and a keyword. The `__expected` column loads `customAssertion.ts`, which checks for that row’s keyword as a whole word. Echo returns each translation without a model request. Change a keyword to see the corresponding row fail.

## Run the example

```bash
npx promptfoo@latest init --example eval-custom-grader-csv
cd eval-custom-grader-csv
```

Check the downloaded configuration before running it. Older releases may use a paid provider.

```bash
npx promptfoo@latest eval
```
