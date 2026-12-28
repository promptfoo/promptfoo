---
sidebar_label: Media Storage
sidebar_position: 25
title: Media storage for on-prem deployments
description: Configure S3-compatible, Google Cloud, or Azure storage for generated eval media in Promptfoo Enterprise On-Prem, verify access, and preserve existing results.
---

# Media storage for on-prem deployments

Organization administrators can configure external storage for generated images, audio, and video under **Organization → Media Storage** in Promptfoo Enterprise On-Prem. Promptfoo Cloud manages its own storage.

With external storage off, the server rejects new media file uploads. Results can still contain base64 media in the application database. Test playback after a database restore. The open-source [self-hosted server](/docs/usage/self-hosting/) also stores files in its configuration directory. Back up that directory when using the open-source server.

## Prepare storage

Create the bucket or container before configuring Promptfoo. Provide credentials that can read object content and metadata and write objects in the selected storage location. Promptfoo does not delete stored objects, including when an eval is deleted. Keep storage private and manage retention separately. Multiple evals may share an object.

Each Promptfoo server instance that serves blob routes needs access to the storage endpoint and credentials. Separate scan workers submit results through the Promptfoo server. Browsers need access to the storage endpoint when the server redirects media requests to signed URLs.

For AWS S3, allow `s3:GetObject` and `s3:PutObject`, plus any permissions required by your bucket's encryption configuration. [Metadata reads also use `s3:GetObject`](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html). For other providers, consult the [Cloud Storage permissions reference](https://cloud.google.com/storage/docs/access-control/iam-permissions) or your Azure storage administrator for the credentials described below.

## Configure a provider

1. Open **Organization → Media Storage** as an organization administrator.
2. Turn on **Enable external media storage**.
3. Select a **Provider** and enter its settings.

| Provider                       | Required fields                                                                                                          | Optional fields                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| **S3-Compatible Storage**      | **Bucket Name**, **Region**, **Access Key ID**, **Secret Access Key**                                                    | **Custom Endpoint**, **Key Prefix** |
| **Google Cloud Storage (GCS)** | **Bucket Name**, **Project ID**, and either a **Service Account JSON Path** or both **Client Email** and **Private Key** | **Key Prefix**                      |
| **Azure Blob Storage**         | **Container Name**, **Account Name**, and either **Connection String** or **Account Key**                                | **Key Prefix**                      |

4. Set **Key Prefix** if you need a different path. Promptfoo defaults to `media/` and adds organization and team directories beneath it.
5. Click **Save Settings**.

Leave **Custom Endpoint** empty for a new AWS S3 connection. For MinIO or another S3-compatible service, set the endpoint to enable path-style requests. Clearing the field can retain the previous endpoint. Explicitly reset or replace it using your release’s supported procedure and verify the saved destination before sending new credentials or media.

For GCS, mount the key file at the configured path, such as `/etc/promptfoo/gcs-key.json`, on every server instance that serves blob routes. Alternatively, enter the service account's `client_email` and `private_key` in **Client Email** and **Private Key**.

For Azure, a saved **Connection String** is used for uploads and reads, and a saved **Account Key** signs playback URLs. A blank **Connection String** or **Account Key** keeps its saved value, so when both are saved, replace both when rotating access.

## Verify uploads and playback

**Storage Status** reflects the saved settings. To test the connection, verify both an upload and playback.

1. After saving, confirm that **Storage Status** reports external storage as active.
2. Run a small eval that generates media with new content. Promptfoo can reuse an existing object for identical content.
3. Confirm that an object appears beneath the configured prefix in your bucket or container.
4. Reopen the eval result in a browser and view or play the media.

## Change settings without losing access

Enabling external storage affects new media. Existing inline media stays in the database, and existing objects stay in their original location.

Promptfoo uses the current organization settings for new requests to external media. Disabling storage blocks those requests. Previously issued signed URLs can still work until they expire (one hour by default) or storage permissions change.

### Migrate media

1. Pause uploads and record the current destination and prefix.
2. Copy objects to the new destination. Keep their paths relative to the prefix, including organization and team directories.
3. Save the new settings. Open an older item through Promptfoo and upload a test item before resuming uploads. A previously issued URL can still point to the old destination.
4. If either check fails, restore the previous settings. Keep both copies so you can recover any new uploads.

### Rotate credentials

When rotating credentials, keep the destination and prefix and supply complete replacement credentials. For GCS credentials entered in the form, replace **Client Email** and **Private Key** together. For a GCS key file, mount the replacement at a new path and update **Service Account JSON Path** so the server creates a new storage client. Blank secret fields can preserve saved credentials. Verify a new upload and playback of older media before revoking the old credentials.

## API configuration

Use `PATCH /api/v1/organizations/{id}` with `mediaStorageEnabled` and `mediaStorageConfig`. See **Patch organization** in the [API reference](/docs/api-reference/) for provider schemas. Your installed deployment's `/static/openapi.json` describes the API for its release.

## Troubleshooting

| Symptom                            | Check                                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Settings save, but uploads fail    | Check that the bucket or container exists, credentials allow writes, and the server can reach the endpoint. |
| Media uploads but will not display | Object read access, signed-URL credentials, and browser access to the storage endpoint.                     |
| GCS key file cannot be read        | The path exists inside the relevant container or pod and is readable by the application user.               |

See [Findings and Reports](./findings.md) to review saved results.
