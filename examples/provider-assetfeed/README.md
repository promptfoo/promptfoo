# provider-assetfeed (AssetFeed)

Read the text from a receipt image with AssetFeed's OCR model and grade it with a `similar` assertion that uses AssetFeed's embedding model. Both calls use promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-assetfeed
cd provider-assetfeed
```

Create a key at [assetfeed.com/api-keys](https://assetfeed.com/api-keys) and set `ASSETFEED_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

You can try the models in the browser first at [assetfeed.com/models](https://assetfeed.com/models). See the [provider guide](https://www.promptfoo.dev/docs/providers/assetfeed/) for configuration details.
