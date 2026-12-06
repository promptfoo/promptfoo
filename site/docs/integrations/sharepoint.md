---
title: SharePoint Integration
sidebar_label: SharePoint
description: Load reviewed SharePoint CSV test cases with a Microsoft Entra app. Register only the public certificate, protect the private key, and control result sharing.
---

# SharePoint Integration

Promptfoo can load test cases from a SharePoint CSV using a Microsoft Entra application and certificate-based authentication.

## Prerequisites

1. **Install Peer Dependencies**

   ```bash
   npm install @azure/msal-node
   ```

2. **Set Up Azure AD Application**
   - Register an application in [Microsoft Entra](https://portal.azure.com/) under **App registrations**
   - Grant the application the SharePoint read permissions it needs and obtain administrator consent. `Sites.Read.All` grants broad access, so review whether a narrower grant is available for your tenant and application.
   - Register the **public certificate** on the application. Keep the private key on the machine that runs Promptfoo; do not upload it to Entra. The local PEM file referenced by `SHAREPOINT_CERT_PATH` must contain both the private key and certificate.
   - Restrict access to that PEM file and keep it out of the repository, logs, and CI artifacts.

   Ask your tenant administrator to confirm the app registration and site permissions. See [Microsoft's certificate registration instructions](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials?tabs=certificate).

3. **Configure Environment Variables**

   Set the following environment variables:

   ```bash
   export SHAREPOINT_CLIENT_ID="your-application-client-id"
   export SHAREPOINT_TENANT_ID="your-azure-tenant-id"
   export SHAREPOINT_CERT_PATH="/path/to/sharepoint-certificate.pem"
   export SHAREPOINT_BASE_URL="https://<verified-tenant>.sharepoint.com"
   ```

   Or create a `.env` file in the directory where you run Promptfoo:

   ```bash title=".env"
   SHAREPOINT_CLIENT_ID=your-application-client-id
   SHAREPOINT_TENANT_ID=your-azure-tenant-id
   SHAREPOINT_CERT_PATH=/path/to/sharepoint-certificate.pem
   SHAREPOINT_BASE_URL=https://<verified-tenant>.sharepoint.com
   ```

   :::caution
   Keep `.env` and the private PEM file out of version control. Set `SHAREPOINT_BASE_URL` only to a tenant you have verified; Promptfoo sends a bearer token to that URL.
   :::

## Importing Test Cases from SharePoint

Before loading a CSV, review who can edit it and inspect its contents. External test files can contain executable assertions and file references; loading a suite is not a safe way to inspect untrusted content. After that review, specify the file URL in your configuration. Set `sharing: false` and run `promptfoo eval --no-share` to prevent automatic Cloud sharing. Results and response caches may still be retained locally:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: 'SharePoint CSV Import Example'
sharing: false
prompts:
  - 'Please translate the following text to {{language}}: {{input}}'
providers:
  - openai:responses:gpt-6-luna
  - anthropic:claude-sonnet-5
# highlight-start
tests: '{{ env.SHAREPOINT_BASE_URL }}/sites/yoursite/Shared%20Documents/test-cases.csv'
# highlight-end
```

The SharePoint CSV file should be structured with columns that define the test cases:

```csv title="test-cases.csv"
language,input,__expected
French,Hello world,icontains: bonjour
German,I'm hungry,llm-rubric: is german
Swahili,Hello world,icontains: jambo
```

See [loading assertions from CSV](/docs/configuration/expected-outputs/#load-assertions-from-csv) for the accepted column and assertion syntax. An `llm-rubric` assertion sends the test content and response to its grading provider as well as the target provider.

## Environment Variables

| Variable               | Description                                             | Required |
| ---------------------- | ------------------------------------------------------- | -------- |
| `SHAREPOINT_CLIENT_ID` | Azure AD application (client) ID from app registration  | Yes      |
| `SHAREPOINT_TENANT_ID` | Azure AD tenant (directory) ID                          | Yes      |
| `SHAREPOINT_CERT_PATH` | Path to PEM file containing private key and certificate | Yes      |
| `SHAREPOINT_BASE_URL`  | Base URL of your SharePoint site                        | Yes      |

## Using Custom Providers for Model-Graded Metrics

Set `defaultTest.options.provider` to choose the text grader and embedding provider for model-graded assertions. These providers may receive test data and target responses; choose them accordingly.

```yaml
sharing: false
prompts:
  - 'Translate {{input}} into {{language}}.'
providers:
  - openai:responses:gpt-6-luna
  - anthropic:claude-sonnet-5
tests: '{{ env.SHAREPOINT_BASE_URL }}/sites/yoursite/Shared%20Documents/test-cases.csv'
defaultTest:
  options:
    provider:
      text:
        id: ollama:chat:llama3.3:70b
      embedding:
        id: ollama:embeddings:mxbai-embed-large
```

For more details on customizing the LLM grader, see the [model-graded metrics documentation](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader).
