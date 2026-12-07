# provider-minimax (MiniMax)

Send one factual question to the configured MiniMax M3 and M2.7 chat routes. An uncached run normally makes two MiniMax target requests and checks the expected word locally; it does not use a judge or establish broader factual accuracy.

## Configure the MiniMax routes

`npx promptfoo@latest init --example provider-minimax` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root. Set `MINIMAX_API_KEY` in your environment first.

```bash
npm run local -- eval -c examples/provider-minimax/promptfooconfig.yaml --no-cache --no-share
```

MiniMax receives the prompt, and Promptfoo can retain the responses locally.
