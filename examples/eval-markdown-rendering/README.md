# eval-markdown-rendering (Inspect Markdown rendering)

Echo three Markdown fixtures into the results viewer. Each embeds two tiny synthetic PNGs as data URLs, so viewing them does not request images from an external host. The final case deliberately fails its assertion to exercise the failed-result display.

## Run the Markdown rendering fixture

The released or fallback copy is not this checkout. Inspect it separately before evaluation; the checked-in fixture is the version described here. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-markdown-rendering
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-markdown-rendering/promptfooconfig.yaml --no-share
npm run local -- view
```

This is a rendering fixture, not an image-quality evaluation.
