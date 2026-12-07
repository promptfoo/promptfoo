# openai-vision (OpenAI Vision Model Example)

Send one authored question and the bundled Blue Marble image data to OpenAI GPT-6 Sol. A local case-insensitive substring assertion checks whether the response includes `Earth`; it does not verify every visual detail.

## Evaluate the bundled image

```bash
npx promptfoo@latest init --example openai-vision
cd openai-vision
```

Before evaluating, provide an approved destination-specific `OPENAI_API_KEY` and verify access to the configured model:

```bash
npx promptfoo@latest eval --no-share --no-write
```

The successful uncached case makes one paid target request and no judge call. `prompt.json` combines text and image input; the bundled `file://assets/earth.txt` supplies image data. An HTTPS image URL can also expose its URL or content to OpenAI and may cause the image origin to receive a fetch. Use only authorized images and review local media, caches, exports, and provider retention.

The bundled image is NASA's [Blue Marble photograph from Apollo 17](https://www.nasa.gov/image-article/blue-marble-image-of-earth-from-apollo-17/).
