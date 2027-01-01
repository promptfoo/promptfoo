# provider-spicyapi (SpicyAPI)

Compare two SpicyAPI chat models and grade a similarity assertion with SpicyAPI's `openai/text-embedding-3-small/embedding` model, using promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-spicyapi
cd provider-spicyapi
```

Create an API key (`sk-spicy-...`) in the [SpicyAPI console](https://spicyapi.ai/console/keys) and set `SPICY_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

For current model IDs, see the [SpicyAPI catalog](https://spicyapi.ai/models) or `GET https://api.spicyapi.ai/v1/models`. See the [provider guide](https://www.promptfoo.dev/docs/providers/spicyapi/) for configuration details.
