# provider-tokenlab (TokenLab OpenAI-compatible Gateway)

Compare a Chat Completions request and a Responses request through Promptfoo's OpenAI provider. Check the [supported request formats](https://tokenlab.sh/docs/en/guides/api-formats) for your models before running the example. Change the model IDs in `promptfooconfig.yaml` if needed.

## Usage

```sh
npx promptfoo@latest init --example provider-tokenlab
cd provider-tokenlab
```

Set `TOKENLAB_API_KEY` through your secret manager. Only proceed if you trust the endpoint and have reviewed its data and billing policies. The four test cases make live requests to TokenLab and can incur charges.

```sh
npx promptfoo@latest eval --no-cache --no-share -o results.json
```

Check each provider's output in `results.json`. Both should classify a request about response time as `latency` and a request about listing available models as `discovery`. Check errors separately to distinguish an unavailable route from a wrong answer.
