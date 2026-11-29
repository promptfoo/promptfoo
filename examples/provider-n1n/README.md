# provider-n1n (n1n Chat Evaluation)

Check whether a chat model on n1n returns the exact text requested. Requests use n1n credits.

## Run the example

```sh
npx promptfoo@latest init --example provider-n1n
cd provider-n1n
export N1N_API_KEY=your_n1n_key
npx promptfoo@latest eval -o results.json
```

If your account uses a different model or endpoint, update `promptfooconfig.yaml` before running the eval. See the [n1n provider guide](https://www.promptfoo.dev/docs/providers/n1n/).

Open `results.json` to inspect the output, score, and token usage.
