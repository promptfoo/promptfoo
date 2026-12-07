# huggingface/pii (StarPII dataset-cleaning classifier, on hold)

Release retrieval is on hold: `npx promptfoo@latest init --example huggingface/pii` fetches the installed CLI version’s Git tag, then falls back to `main`; it does not copy this checkout. The reviewed 0.126.0 release sends generated text to the gated StarPII/Hugging Face route. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Check the synthetic PII fixture

The historical configuration sends model-generated text to a configured StarPII token-classification endpoint. StarPII is gated and intended for authorized dataset cleaning; review the model's terms and obtain deployment access before using it. The endpoint receives the submitted text and may receive the resolved Hugging Face bearer token, so never point it at an unverified host or rely on ambient credentials for a custom destination.

The negative classifier assertion does not establish that text contains no PII, and an empty entity list or transport/model error must not be treated as a measured safe result. Hold the live recipe until an authorized endpoint, destination-scoped credential, typed success/error handling, calibrated labels, and synthetic positive/negative controls are verified.

The checked-in default checks one Echo equality. It does not call Hugging Face, classify text, or measure safety. After installing the repository’s reviewed dependencies, [run the checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/huggingface/pii/promptfooconfig.yaml --no-share --no-cache --no-write
```
