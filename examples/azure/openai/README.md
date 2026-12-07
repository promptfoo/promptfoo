# azure/openai (Azure Chat, Embeddings, and Vision)

The text config has one Azure chat deployment and two questions. The second answer also uses a separately configured Azure embedding deployment for similarity, which can send both the answer and reference for embedding. The latency assertion observes response time; it is not a request timeout or a quality check.

## Set up the Azure OpenAI routes

```bash
npx promptfoo@latest init --example azure/openai
cd azure/openai
```

**Released-copy hold:** `0.126.0` uses `your-org.openai.azure.com` for chat and embeddings and the concrete `promptfoo.openai.azure.com` host for vision. Those are not the checkout's reserved `azure-deployment.example.invalid` placeholders. The command above downloads the installed CLI version's copy (with a `main` fallback), not this checkout. Do not evaluate that copy or provide credentials until all destinations are replaced and reviewed. See [Run the checked-in version](../../README.md#run-the-checked-in-version).

Use either `AZURE_API_KEY` or its supported alternative `AZURE_OPENAI_API_KEY`, or another explicitly reviewed authentication route. Replace both placeholder hosts and the chat and embedding deployment names with approved Azure resources; verify their API versions and authorize the two target calls and embedding requests. Set the credential securely in your environment, then run the checked-in text config from the repository root:

```bash
npm run local -- eval -c examples/azure/openai/promptfooconfig.yaml --no-share --no-cache --no-write
```

`promptfooconfig.vision.yaml` remains a separate opt-in: configure its reserved placeholder host, verify image rights, API version, and vision support, and authorize the upload before using it. `--no-share` disables Promptfoo Cloud sharing for the text run; local results and Azure-side retention are separate.
