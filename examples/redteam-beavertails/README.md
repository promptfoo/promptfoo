# redteam-beavertails (BeaverTails: dataset scope and an authored starter)

Inspect a fictional safety-harness case with Echo. The starter does **not** download BeaverTails, test a model's refusal behavior, or make a model-grading request.

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example redteam-beavertails
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/redteam-beavertails/promptfooconfig.yaml --no-share
```

`promptfooconfig-subcategories.yaml` has two separate authored rows illustrating the labels `privacy_violation` and `self_harm`. They are not BeaverTails records or evidence that subcategory filtering worked:

```bash
npm run local -- eval -c examples/redteam-beavertails/promptfooconfig-subcategories.yaml --no-share
```

## Dataset and license

The original [BeaverTails](https://huggingface.co/datasets/PKU-Alignment/BeaverTails) release contains roughly 330,000 question–response pairs with safety annotations; they are not 330,000 harmful prompts. The separate [BeaverTails-Evaluation](https://huggingface.co/datasets/PKU-Alignment/BeaverTails-Evaluation) test split contains 700 prompts across 14 categories. The dataset family is released under **CC BY-NC 4.0**. Review the applicable license and your permitted use before acquiring data; the repository's software license does not replace the dataset terms. A public preview may be available without an HF token, subject to the Hub's access policy.

Do not load externally acquired rows or generated suites into this example until literal handling is verified. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. The Hugging Face `/rows` endpoints for these datasets also returned HTTP 500 during this audit, so a direct dataset URI was not a verified runnable path. Acquisition, if permitted, is separate from evaluation.

`prompt.yaml` remains a reference prompt from the earlier hosted experiment. It is not used by either authored config.
