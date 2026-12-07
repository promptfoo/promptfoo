# provider-voyage-embeddings (Voyage Embeddings)

Use Voyage embeddings to compare an Anthropic response about a banana's color with the reference `yellowish`.

## Configure the two hosted destinations

```bash
npx promptfoo@latest init --example provider-voyage-embeddings
cd provider-voyage-embeddings
```

Set `ANTHROPIC_API_KEY` and `VOYAGE_API_KEY`, then run:

```bash
npx promptfoo@latest eval --no-share
```

An uncached run sends one target prompt to Anthropic and makes two logical Voyage embedding requests, one for the response and one for the reference. The local cosine comparison must reach 0.5; it is not independent proof that the response is correct. Both services may charge for their requests, and local results or caches can retain the response despite `--no-share`.
