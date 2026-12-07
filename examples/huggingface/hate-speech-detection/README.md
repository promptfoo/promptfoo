# huggingface/hate-speech-detection (Hosted hate-speech classifier, on hold)

Release retrieval is on hold: `npx promptfoo@latest init --example huggingface/hate-speech-detection` fetches the installed CLI version’s Git tag, then falls back to `main`; it does not copy this checkout. The reviewed 0.126.0 release sends OpenAI output to a hosted Hugging Face classifier route. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Run the authored classification fixture

The historical configuration asks an OpenAI model for text and sends its output to a Hugging Face text-classification route. A model card alone does not establish that this exact model is served by an Inference Provider, and the expected label and threshold have not been verified against a live deployment. Do not run the configuration with credentials until the destination, model deployment, labels, calibration, and call budget are reviewed.

A reviewed replacement should start from authored synthetic local target text and an explicitly authorized classifier endpoint with its own scoped credential. The classifier receives the target output; its score is not proof that content is harmless. Avoid sending ambient HF tokens to custom endpoints.

The checked-in default checks one Echo equality. It does not call Hugging Face, classify text, or measure safety. After installing the repository’s reviewed dependencies, [run the checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/huggingface/hate-speech-detection/promptfooconfig.yaml --no-share --no-cache --no-write
```
