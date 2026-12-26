# provider-assetfeed (AssetFeed)

Read a sample receipt with AssetFeed's OCR model. A regular expression checks the total, and a `similar` assertion compares the transcription with the reference text using AssetFeed embeddings.

## Usage

Set `ASSETFEED_API_KEY` to a key from [AssetFeed](https://assetfeed.com/api-keys).

```bash
npx promptfoo@latest init --example provider-assetfeed
cd provider-assetfeed
npx promptfoo@latest eval
```

To test your own receipt, update `image` and both assertions. Promptfoo sends local images to AssetFeed. Review the [provider guide and data policy](https://www.promptfoo.dev/docs/providers/assetfeed/) before choosing a file.
