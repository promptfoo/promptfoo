# eval-python-assert (Python Assertions)

Check two scripted outputs with trusted Python assertion files. One returns a detailed result whose parent and child scores agree; the other reads an allowed fruit list from assertion configuration.

## Run the Python assertion fixture

The released or fallback copy is not this checkout. Inspect it separately before evaluation; the checked-in fixture is the version described here. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-python-assert
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-python-assert/promptfooconfig.yaml --no-share
```

Python must be available to Promptfoo. The default makes two Echo evaluations and runs the Python files locally, with no hosted model or grader. `promptfooconfig-external.yaml` is the same external-file setup. To try the two inline checks instead, run `npm run local -- eval -c examples/eval-python-assert/promptfooconfig-inline.yaml --no-share`; the numeric result uses an explicit `0.75` threshold.

Python assertions execute trusted code with the host process's privileges, including in safe mode. The bundled functions do not print prompt, variables, context, or configuration. An explicitly enabled Python debug mode can expose inherited subprocess streams, and evaluation results may still be written locally.
