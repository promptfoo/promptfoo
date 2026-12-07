# provider-flexai (FlexAI)

Send two short questions to two chat models through FlexAI's OpenAI-compatible API. The gold-symbol check runs locally. The ice-density case also compares each response with a reference using FlexAI's `bge-m3` embeddings: four target rows and normally up to four additional embedding requests in an uncached run. Similarity is an illustrative comparison, not proof of factual accuracy.

## Configure FlexAI access

`npx promptfoo@latest init --example provider-flexai` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root. Set `FLEXAI_API_KEY` in your environment first.

```bash
npm run local -- eval -c examples/provider-flexai/promptfooconfig.yaml --no-cache --no-share
```

FlexAI receives the questions, generated answers, and similarity reference. `max_tokens: 4096` bounds the configured completion budget, including reasoning where supported. Review local results before export or sharing. Check the [FlexAI catalog](https://flex.ai/models) for route availability.
