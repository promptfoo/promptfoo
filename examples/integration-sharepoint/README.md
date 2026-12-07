# integration-sharepoint (SharePoint Integration Example)

This example directory contains a SharePoint CSV importer configuration. Treat the checked-in remote URL as a placeholder, not as an approved destination. Do not load or evaluate remote CSV rows until the configuration-loading and rendering path has verified literal handling of untrusted cell values.

## Prerequisites

A remote import requires an administrator-approved Entra application, a certificate/private-key pair protected from other users, and permission scoped to the intended SharePoint site. Verify the site, file URL, tenant, and credential recipient before using them. Installing or configuring the importer does not make CSV contents trusted.

## Setup

Initialize the example for inspection:

```bash
npx promptfoo@latest init --example integration-sharepoint
cd integration-sharepoint
```

Keep credentials in an approved secret mechanism. A local `.env` file must be excluded from version control and protected on disk. Do not put real credentials into a placeholder tenant URL.

CSV `__expected` cells can select assertions. Values such as `llm-rubric` can send prompts and responses to a text judge; `similar` can send the response and reference to an embedding service. Inspect and explicitly configure those recipients before any authorized import.

## Running the Example

The remote configuration remains on hold. For a local wiring check, create your own trusted `./authored.yaml`:

```yaml
prompts:
  - '{{input}}'
providers:
  - echo
tests:
  - vars:
      input: Synthetic fixture
    assert:
      - type: equals
        value: Synthetic fixture
```

```bash
npx promptfoo@latest eval -c authored.yaml --no-share --no-write
```

This fixture does not authenticate to SharePoint or test a remote import.
