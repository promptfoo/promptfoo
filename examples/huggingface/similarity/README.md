# huggingface/similarity (Hugging Face Sentence Similarity)

The bundled config has two prompt templates, two OpenAI Chat targets, three languages, and three source phrases. Variable expansion creates 36 logical target cases and up to 36 separate Hugging Face sentence-similarity checks. Hugging Face receives the model output and the configured reference; OpenAI receives each translation prompt. `HF_TOKEN` or `HF_API_TOKEN` may be used by the adapter when supplied, and OpenAI needs its own credential.

## Run the sentence-similarity eval

```bash
npx promptfoo@latest init --example huggingface/similarity
cd huggingface/similarity
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../../README.md#run-the-checked-in-version).

The current assertion compares every output with the English phrase `Hello world`, including outputs translated from other source phrases. Its `0.2` threshold is illustrative and does not establish translation fidelity. Replace the reference with a correct per-case target-language answer, verify that the selected similarity model is actually served at the chosen endpoint, and calibrate the threshold against positive and negative examples. Start with one case and one target, then use `--no-share` if Cloud sharing is not intended; local results and hosted recipients remain separate.
