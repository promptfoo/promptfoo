# compare-phi-vs-llama (Compare locally installed Phi and Llama models)

Ask Phi 4 and Llama 4 about 16 topics using a local Ollama server. This config records their answers; it has no assertions or separate judge.

## Compare Phi and Llama

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-phi-vs-llama
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
ollama pull llama4
ollama pull phi4
npm run local -- eval -c examples/compare-phi-vs-llama/promptfooconfig.yaml --no-share
```

The pulls download model weights. Once the models are installed and Ollama is running locally, the evaluation has 32 target cases. Check that your machine has enough memory and disk space for the selected models, or replace their IDs in `promptfooconfig.yaml`.
