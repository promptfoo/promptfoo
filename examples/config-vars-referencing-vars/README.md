# config-vars-referencing-vars (Resolve a variable inside another variable)

Render `sentence` into a prompt; the first authored case also resolves `topic` inside `sentence`. Echo records the three resulting prompts locally. No assertions are configured.

## Check the variable references

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-vars-referencing-vars
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-vars-referencing-vars/promptfooconfig.yaml --no-share
```

Nested rendering is intentional here. Do not supply unreviewed external variable values or secrets as templates.
