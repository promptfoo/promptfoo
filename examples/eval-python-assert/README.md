# eval-python-assert (Python Assertions)

With Python 3 on your PATH, evaluate sample strings from Echo without a model request.

- `promptfooconfig-external.yaml` loads `assert.py` by function name and passes a list of allowed fruits to `assert_with_config.py`. The first assertion returns named scores and a result for each component. Remove one required word to see a partial score and a failed assertion.
- `promptfooconfig-inline.yaml` evaluates a Boolean and a numeric score with a threshold.

See the [Python assertion reference](https://www.promptfoo.dev/docs/configuration/expected-outputs/python/) for return formats.

## Run the example

```bash
npx promptfoo@latest init --example eval-python-assert
cd eval-python-assert
```

Check the downloaded configuration before running it. Older releases may use a paid provider.

```bash
npx promptfoo@latest eval -c promptfooconfig-external.yaml
npx promptfoo@latest eval -c promptfooconfig-inline.yaml
```
