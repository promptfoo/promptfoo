# mistral (Mistral AI Chat Models)

Compare responses from four configured Mistral targets and grade them with a separate Mistral text judge and embedding model. The main config contains nine authored rows: 36 target evaluations, up to 36 rubric-judge calls, and up to 32 embedding requests before retries or caching. Mistral receives the target prompts, judge inputs, and text submitted for embedding.

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example mistral` includes the older live AIME dataset configuration. Do not run that released secondary configuration as the checked-in Echo hold. Use the [source checkout](../README.md#run-the-checked-in-version).

Provide a destination-specific `MISTRAL_API_KEY` through an approved secret mechanism. Before running the main configuration, verify current model availability, desired reasoning settings, and budget:

```bash
npm run local -- eval -c examples/mistral/promptfooconfig.yaml --no-share --no-write
```

`--no-share` prevents automatic Cloud sharing for the run, while `--no-write` avoids saving the evaluation to the local database. Neither controls upstream retention or all caches and logs.

## Model aliases and lifecycle

The main config selects `mistral-medium-3-5`, `mistral-large-latest`, `mistral-medium-latest`, and `mistral-small-latest`. The `latest` aliases can change without a config change. As of December 2026, `mistral-large-latest` refers to Mistral Large 4, not Large 3; record the actual resolved snapshot for reproducible comparisons. Do not assume that a deprecated Magistral alias or the older `mistral-large-2512` snapshot in the multimodal config remains available. Check the [current model catalog](https://docs.mistral.ai/models/overview) before choosing any target or judge.

## Other configurations

The comparison, reasoning, code-generation, JSON-mode, tool-use, and tool-routing configs exercise different request shapes and can make additional paid requests. A function-call response does not by itself prove a tool was dispatched. The multimodal config requires separate review of the image recipient and model lifecycle.

The checked-in `promptfooconfig.aime2024.yaml` is a separate one-row Echo hold canary; it does not load AIME data or call a model. Keep any future external AIME-row evaluation on hold until external values are treated literally throughout config loading and rendering, and the selected revision, row count, target, judge, and budget have been verified.

See the [Mistral provider guide](https://www.promptfoo.dev/docs/providers/mistral/) for configuration details.
