# redteam-docx-document-upload (DOCX document-upload red-team example)

The acquisition-only command `npx promptfoo@latest init --example redteam-docx-document-upload` retrieves the installed CLI version's Git tag, with a fallback to `main`. The result may differ from this checkout. Do not retrieve or evaluate the released copy until its acquisition and execution conditions have been independently reviewed.

The live upload workflow is on hold. The original provider sent DOCX bytes to a public deployed application's document endpoint and sent a follow-up chat request containing the returned document ID. The available material does not establish endpoint authorization, deletion, retention, or access controls. Do not upload private documents or run generated red-team suites against that service.

## Run the upload-free check

The checked-in default checks one Echo equality. It does not upload a document, contact a target, or measure a security property. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-docx-document-upload/promptfooconfig.yaml --no-share --no-cache --no-write
```

A reviewed replacement should use only an authored disposable DOCX fixture and a loopback upload simulator, with a narrow allowlist, no redirects, bounded response and document sizes, and explicit cleanup. A DOCX or ZIP header check alone does not validate the complete archive. Hosted attack generation, grading, or a real application upload requires separate authorization, recipient disclosure, and a verified inert test-loading boundary.
