# config-pdf-files (PDF Prompt Formatting)

`prompt.py` reads the selected local PDF, base64-encodes its bytes, and formats the input for Google, Anthropic, and OpenAI. The single bundled row therefore uploads the document to three separate hosted targets. The local `contains: '2'` assertion checks only for that character in the answer; it does not verify that the document was read correctly or that the diagram count is accurate.

## Review the PDF inputs

```bash
npx promptfoo@latest init --example config-pdf-files
cd config-pdf-files
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Review the Python function as trusted host code and use one user-owned synthetic PDF and one approved target first. Its file path is read locally with the process's permissions; do not allow an untrusted row to select it. Confirm document rights and confidentiality, model support, recipient, and retention before uploading. Disable sharing if intended; that does not prevent the upload or local/provider storage.
