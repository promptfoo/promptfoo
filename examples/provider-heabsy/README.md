# provider-heabsy (Heabsy)

Compare two Heabsy chat models using promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-heabsy
cd provider-heabsy
```

Create a key at [platform.heabsy.com/keys](https://platform.heabsy.com/keys) and set `HEABSY_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

Both models use `max_tokens: 4096` and low reasoning effort. Reasoning tokens count toward the limit; increase it if a model runs out before answering. `showThinking: false` keeps reasoning out of the graded answer.

For current model IDs, see the [Heabsy catalog](https://heabsy.com/models). See the [provider guide](https://www.promptfoo.dev/docs/providers/heabsy/) for configuration details.
