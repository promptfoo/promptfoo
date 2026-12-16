# provider-notholy (NotHoly)

Compare two abliterated NotHoly models on short security questions, using promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-notholy
cd provider-notholy
```

Create a key on the [NotHoly API keys page](https://notholy.com/console/api-keys) and set `NOTHOLY_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

Both models use `max_tokens: 4096` and low reasoning effort. Reasoning tokens count toward the limit; raise it if a model runs out before answering. `showThinking: false` keeps reasoning out of the graded answer.

`GET https://api.notholy.com/v1/models` lists current model IDs. See the [provider guide](https://www.promptfoo.dev/docs/providers/notholy/) for configuration details and red team setup.
