# provider-lm-studio (LM Studio HTTP example)

Retrieve the released example for inspection:

```bash
npx promptfoo@latest init --example provider-lm-studio
```

This downloads the installed CLI version’s tagged files, or `main` as a fallback; inspect them separately from the checkout.

## Configure the loopback server

This configuration targets an LM Studio Chat Completions server on your own machine. It uses the bundled `prompts.json`, `promptfooconfig.yaml`, and `parser.js`; do not replace them with a second configuration copied from this README.

Before running, bind LM Studio to loopback, load a model you are authorized to use, and replace the configured model value with the exact API model ID shown by your server. The GGUF repository name is not necessarily that ID. Verify the actual request sends `messages` as a JSON array rather than a JSON-encoded string; that wire shape has not been validated here. Model downloads and package installation may contact external services even when inference is local.

Once the request is verified and repository dependencies are installed, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/provider-lm-studio/promptfooconfig.yaml --no-share --no-cache --no-write
```

The bundled test makes one target attempt; the parser extracts `choices[0].message.content`.
