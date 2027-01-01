---
sidebar_label: Google Sheets
description: Read reviewed Google Sheets test data with public access or Google credentials. Understand formula interpretation and overwrite risks before exporting results.
---

# Google Sheets Integration

Promptfoo can read Google Sheets test data anonymously when a sheet is public, or through Google Application Default Credentials when authentication is required. Treat sheet contents as untrusted until you have reviewed who can edit them and inspected their assertions and file references without loading the suite.

## Importing Test Cases from Google Sheets

### Public Sheets (Unauthenticated)

For a reviewed public sheet, set `GOOGLE_INPUT_SHEET_URL` to the URL of a sheet you control and use it in the config. This example uses `echo` and deterministic assertions; it does not test a hosted model.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: 'Reviewed Google Sheet import'
sharing: false
prompts:
  - '{{ input }}'
providers:
  - echo
# highlight-start
tests: '{{ env.GOOGLE_INPUT_SHEET_URL }}'
# highlight-end
```

Create a reviewed sheet with columns such as:

```csv title="Google Sheet"
language,input,__expected
French,bonjour,equals:bonjour
German,hallo,equals:hallo
Swahili,jambo,equals:jambo
```

See [loading assertions from CSV](/docs/configuration/expected-outputs/#load-assertions-from-csv) for accepted column syntax. Run `promptfoo eval --no-share` to disable automatic Cloud sharing; results and response caches may still be retained locally.

### Private Sheets (Authenticated)

For private sheets, you'll need to set up Google's Default Application Credentials:

1. **Check the optional package for authenticated reads and writes**

   Standard npm installs include the package for your Promptfoo version. Public-sheet CSV imports work without it. If you omitted optional dependencies, use the package named in the CLI error. For example, run `npm install google-auth-library`. Run the command in the project where Promptfoo is installed, or add `-g` for a global npm installation.

2. **Set Up Authentication**
   - Create a [service account](https://console.cloud.google.com/iam-admin/serviceaccounts) in Google Cloud
   - Prefer short-lived Application Default Credentials or workload identity when available. If a service-account JSON key is necessary, protect it as a private credential and keep it out of repositories, logs, and artifacts.
   - Enable the [Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com) (`sheets.googleapis.com`)
   - Share your sheet with the service account email (`your-service-account@project-name.iam.gserviceaccount.com`) with at least viewer permissions

3. **Configure Credentials**

   ```bash
   export GOOGLE_APPLICATION_CREDENTIALS="/path/to/your/service-account-file.json"
   ```

4. **Use the Same URL Format**
   ```yaml
   tests: '{{ env.GOOGLE_INPUT_SHEET_URL }}'
   ```
   The system will automatically use authenticated access when the sheet is not public.

## Writing Evaluation Results to Google Sheets

The `outputPath` setting or CLI `-o` option can write eval results to an authenticated Google Sheet. The writer sends raw test variables and prompt outputs using Google's `USER_ENTERED` mode. Content beginning with `=` can be interpreted as a spreadsheet formula. Do **not** use direct Sheets output for attacker-controlled tests or arbitrary model output until an independently reviewed sanitization step or writer fix prevents formula interpretation.

### Basic Usage

For sensitive or untrusted results, create a restricted local report and project only approved, sanitized fields through a separate reviewed uploader. Verify the destination spreadsheet, its collaborators, and retention policy before granting write access. Disabling Promptfoo sharing does not block an explicitly configured Sheets upload.

### Targeting Specific Sheets

If you choose the direct writer for content you have independently established is safe:

- A URL with `gid` updates the selected tab from cell A1 through the report's rectangular range. Existing cells in that range can be overwritten; cells outside the range are not cleared.
- A URL without `gid` creates a new tab named `Sheet` followed by a timestamp, then writes the report there. It still transmits the report to the spreadsheet's collaborators and uses `USER_ENTERED` mode.

### Output Format

The writer includes test variable columns and a column for each prompt/provider output. Headers include the provider and prompt label. Review both headers and cells for sensitive data and formula-like values.

If the same provider and prompt appear more than once (for example, one model at two temperatures), the repeated columns are numbered: `[openai:gpt-5] Translate`, `[openai:gpt-5] Translate (2)`. Set a provider `label` for a more descriptive header.

## Using Custom Providers for Model-Graded Metrics

For reviewed assertions that need model grading or embeddings, choose those providers explicitly with `defaultTest.options.provider`. Graders and embedding services may receive test content and model responses in addition to the target provider.

```yaml
# highlight-start
sharing: false
# highlight-end
prompts:
  - '{{ input }}'
providers:
  - echo
tests: '{{ env.GOOGLE_INPUT_SHEET_URL }}'
defaultTest:
  options:
    provider:
      text:
        id: ollama:chat:llama3.3:70b
      embedding:
        id: ollama:embeddings:mxbai-embed-large
```

For more details on customizing the LLM grader, see the [model-graded metrics documentation](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader).
