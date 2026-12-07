# config-multiple-configs (Merge configuration files)

Combine `configs/config1.yaml` and `configs/config2.yaml` into one evaluation. They share a prompt and two OpenAI providers; their four test cases are merged. There is no configuration file at the example root to edit.

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-multiple-configs
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/config-multiple-configs/configs/config1.yaml examples/config-multiple-configs/configs/config2.yaml --no-share
```

The merged config has eight logical target evaluations before retries or cache hits. Its assertions are local; no separate model grader is configured. From the repository root, the glob `examples/config-multiple-configs/configs/*.yaml` selects the same files.
