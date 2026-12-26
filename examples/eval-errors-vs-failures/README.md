# eval-errors-vs-failures (Errors vs. Failures)

The local provider returns a fixed response unless the prompt includes `!ERROR!`, in which case it throws. Expect one passing test, one provider error, and one failed assertion. The CLI exits with a nonzero status by design. No API key is required.

## Run the example

```bash
npx promptfoo@latest init --example eval-errors-vs-failures
cd eval-errors-vs-failures
```

Check the downloaded configuration before running it. Older releases may use a paid provider.

```bash
npx promptfoo@latest eval
```
