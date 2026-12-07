# config-pdf-variables (PDF Variable Fixture)

The default config runs one authored Echo marker check. It does not read a PDF, contact a model or judge, or assess document summaries.

## Run the PDF variable fixture

Hold `npx promptfoo@latest init --example config-pdf-variables` for release 0.126.0: the released copy extracts PDFs and calls OpenAI rather than running the canary. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/config-pdf-variables/promptfooconfig.yaml --no-cache --no-share --no-write
```

The optional `fetch_pdfs.sh` is separate from the evaluation. It refuses to start unless `PDF_DOWNLOAD_OPT_IN=1` is set, then requests three fixed arXiv URLs over HTTPS without following redirects. Each response must be HTTP 200, fit within 10 MiB, and begin with a PDF signature; the script uses timeouts and refuses to overwrite files. These checks do not establish document rights, content safety, or suitability for third-party processing. Review the source and reuse terms before acquisition. External PDF evaluation remains held until a reviewed configuration defines authorized files, literal rendering, target recipients, and local retention.
