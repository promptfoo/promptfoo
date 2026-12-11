# provider-abliterator (Abliterator)

Compare Abliterator's two abliterated models on technical prompts that aligned models sometimes refuse by mistake, using promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-abliterator
cd provider-abliterator
```

Create a key at [abliterator.ai/keys](https://abliterator.ai/keys) and set `ABL_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

Both models use `max_tokens: 4096` and low reasoning effort. Reasoning tokens count toward the limit; increase it if a model runs out before answering. `showThinking: false` keeps reasoning out of the graded answer.

For current model IDs, see `GET https://abliterator.ai/v1/models`. See the [provider guide](https://www.promptfoo.dev/docs/providers/abliterator/) for configuration details.
