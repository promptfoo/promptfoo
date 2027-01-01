---
sidebar_position: 50
title: Self-hosting
description: Run the Promptfoo web UI and API with Docker or Helm, persist local evaluation data, restrict access, and check the destination before sharing results.
keywords:
  - AI testing
  - configuration
  - Docker
  - Docker Compose
  - Helm
  - Kubernetes
  - LLM eval
  - LLM evaluation
  - promptfoo
  - self-hosting
  - setup guide
  - team collaboration
---

# Self-hosting Promptfoo

The open-source Promptfoo image serves the web UI and API and stores evaluation records in SQLite. It has no built-in authentication: anyone who can reach the server may access stored results or invoke its API. Start with a loopback-only port, then add authentication, TLS, and network restrictions before allowing other users to connect. Target, judge, and other configured services can still receive evaluation data.

:::caution Enterprise Customers
Contact Promptfoo for the enterprise image and deployment instructions before installing the open-source image.
:::

The self-hosted app is an Express server serving the web UI and API.

:::warning
**Self-hosting is not recommended for production use cases.**

- Uses a local SQLite database that requires manual persistence management and cannot be shared across replicas
- Built for individual or experimental usage
- No multi-team support or role-based access control.
- No support for horizontal scalability. Evaluation jobs live in each server's memory and multiple pods cannot share the SQLite database, so running more than one replica (for example in Kubernetes) will lead to "Job not found" errors.
- No built-in authentication or SSO capabilities

For production deployments requiring horizontal scaling, shared databases, or multi-team support, see our [Enterprise platform](/docs/enterprise/).
:::

## Method 1: Using Pre-built Docker Images (Recommended Start)

Run the image locally with persistent storage and no provider credentials by default.

### 1. Pull the Image

Pull the image, or select an image tag whose provenance and version you have verified:

```bash
# Pull latest
docker pull ghcr.io/promptfoo/promptfoo:latest

# Replace TAG with a verified release tag
# docker pull ghcr.io/promptfoo/promptfoo:TAG

# You can verify image authenticity with:
# gh attestation verify oci://ghcr.io/promptfoo/promptfoo:latest --owner promptfoo
```

### 2. Run the Container

Run the container, mapping a local directory for data persistence:

```bash
mkdir -p ./promptfoo_data
docker run -d \
  --name promptfoo_container \
  -p 127.0.0.1:3000:3000 \
  -v "$PWD/promptfoo_data":/home/promptfoo/.promptfoo \
  ghcr.io/promptfoo/promptfoo:latest
```

:::info
`~/.promptfoo/` is the default data directory.
:::

**Key Parameters:**

- **`-d`**: Run in detached mode (background).
- **`--name promptfoo_container`**: Assign a name to the container.
- **`-p 127.0.0.1:3000:3000`**: Publish the unauthenticated API only on the host loopback interface.
- **`-v "$PWD/promptfoo_data":/home/promptfoo/.promptfoo`**: Persist the database and media under a host directory. Protect this directory with appropriate access, backup, and retention controls.
- Pass provider credentials only if the server must run trusted evaluations. Container environment variables can be inspected by privileged users; use your deployment's secret mechanism and avoid putting values in command arguments.

Access the UI at `http://localhost:3000`.

## Method 2: Using Docker Compose

For managing multi-container setups or defining configurations declaratively, use Docker Compose.

### 1. Create `docker-compose.yml`

Create a `docker-compose.yml` file in your project directory:

```yaml title="docker-compose.yml"
version: '3.8'

services:
  promptfoo_container: # Consistent service and container name
    image: ghcr.io/promptfoo/promptfoo:latest # Or pin to a specific version tag
    ports:
      - '127.0.0.1:3000:3000' # Local access to the unauthenticated server
    volumes:
      # Map host directory to container data directory for persistence
      # Create ./promptfoo_data on your host first!
      - ./promptfoo_data:/home/promptfoo/.promptfoo
    environment:
      # Optional: Adjust chunk size for large evals (See Troubleshooting)
      - PROMPTFOO_SHARE_CHUNK_SIZE=10
# Optional: Define a named volume managed by Docker (alternative to host path mapping)
# volumes:
#   promptfoo_data:
#     driver: local
# If using a named volume, change the service volume mapping to:
#     volumes:
#       - promptfoo_data:/home/promptfoo/.promptfoo
```

:::info Using Host Paths vs. Named Volumes
The example above uses a host path mapping (`./promptfoo_data:/home/promptfoo/.promptfoo`) which clearly maps to a directory you create. Alternatively, you can use Docker named volumes (uncomment the `volumes:` section and adjust the service `volumes:`).
:::

### 2. Create Host Directory (if using host path)

If you used `./promptfoo_data` in the `volumes` mapping, create it:

```bash
mkdir -p ./promptfoo_data
```

### 3. Run with Docker Compose

Start the container in detached mode:

```bash
docker compose up -d
```

Stop the container (data remains in `./promptfoo_data` or the named volume):

```bash
docker compose stop
```

Stop and remove the container (data remains):

```bash
docker compose down
```

## Method 3: Using Kubernetes with Helm

:::warning
Helm support is currently experimental. Please report any issues you encounter.
:::

Deploy promptfoo to Kubernetes using the provided Helm chart located within the main promptfoo repository.

:::info
Keep `replicaCount: 1` (the default) as the self-hosted server uses a local SQLite database and in-memory job queue that cannot be shared across multiple replicas.
:::

### Prerequisites

- A Kubernetes cluster (e.g., Minikube, K3s, GKE, EKS, AKS)
- Helm v3 installed (`brew install helm` or see [Helm docs](https://helm.sh/docs/intro/install/))
- `kubectl` configured to connect to your cluster
- Git installed

### Installation

1. **Clone the promptfoo Repository:**
   If you haven't already, clone the main promptfoo repository:

   ```bash
   git clone https://github.com/promptfoo/promptfoo.git
   cd promptfoo
   ```

2. **Install the Chart:**
   From the root of the cloned repository, install the chart using its local path. Provide a release name (e.g., `my-promptfoo`):
   ```bash
   helm install my-promptfoo ./helm/chart/promptfoo \
     --set service.type=ClusterIP
   ```

### Configuration

The chart creates a PVC named `promptfoo` requesting 1Gi with the explicitly named `default` StorageClass. Verify that class exists in your cluster. Keep the service internal and restrict cluster access with network policy or an authenticated proxy.

Customize the installation using a `values.yaml` file or `--set` flags.
The chart pins the image by digest. Setting `image.tag` replaces the entire pin for both the server and the Helm test. Use `<tag>@sha256:<digest>` to pin another image.

To include the OpenCode SDK or npm and npx, [build a custom image](#2-build-the-docker-image) for your cluster's architecture. Push it to your registry, then set its repository, tag and digest in your Helm values.

```yaml
image:
  repository: registry.example.com/team/promptfoo
  tag: 'custom@sha256:<digest>'
```

**Example (`my-values.yaml`):**

```yaml title="my-values.yaml"
persistentVolumesClaims:
  - name: promptfoo
    size: 10Gi
    accessModes:
      - ReadWriteOnce
    storageClassName: default # Replace with a class that exists in your cluster

service:
  type: ClusterIP # Do not expose the unauthenticated API publicly

# Optional: Configure ingress if you have an ingress controller
# ingress:
#   enabled: true
#   className: "nginx" # Or your ingress controller class
#   hosts:
#     - host: promptfoo.example.com
#       paths:
#         - path: /
#           pathType: ImplementationSpecific
#   tls: []
#   #  - secretName: promptfoo-tls
#   #    hosts:
#   #      - promptfoo.example.com
```

Install with custom values:

```bash
# Ensure you are in the root of the cloned promptfoo repository
helm install my-promptfoo ./helm/chart/promptfoo -f my-values.yaml
```

Or use `--set` for quick changes:

```bash
# Ensure you are in the root of the cloned promptfoo repository
helm install my-promptfoo ./helm/chart/promptfoo \
  --set service.type=ClusterIP
```

Refer to the [chart's `values.yaml`](https://github.com/promptfoo/promptfoo/blob/main/helm/chart/promptfoo/values.yaml) for all available options.

### Persistence Considerations

Set `persistentVolumesClaims[*].storageClassName` to an existing class that supports the requested access mode.

## Alternative: Building from Source

If you want to build the image yourself:

### 1. Clone the Repository

```sh
git clone https://github.com/promptfoo/promptfoo.git
cd promptfoo
```

### 2. Build the Docker Image

```sh
# Build for your current architecture
docker build -t promptfoo:custom .

# Or build for a specific platform like linux/amd64
# docker build --platform linux/amd64 -t promptfoo:custom .
```

The default runtime image includes Node.js, Python, and pip. It omits npm, npx, Yarn, Corepack, curl, and setuptools. Run the installed CLI as `promptfoo` or `pf`.

If a custom provider or MCP server launches through `npx`, build with npm and npx included. This also restores npm's bundled dependencies. Only launch trusted packages.

```sh
docker build --build-arg INCLUDE_NPM=true -t promptfoo:with-npm .
```

For the [OpenCode provider](/docs/providers/opencode-sdk), include the SDK version from `package-lock.json` at build time. The SDK works without npm or npx. Add `--build-arg INCLUDE_NPM=true` to the same command if you need both options.

```sh
docker build --build-arg INCLUDE_OPENCODE_SDK=true -t promptfoo:custom .
```

Set the provider's `config.baseUrl` to a trusted OpenCode server. To launch a local server, also install a verified OpenCode CLI for your architecture and Alpine Linux on `PATH` in your custom image. Keep the runtime user as `promptfoo`.

Images built from this Dockerfile are marked as custom containers. To apply a Promptfoo update,
first advance the checkout to the desired release, then rebuild with the same feature flags and redeploy. Choose a base image with a
[supported Node.js version](/docs/installation#nodejs-runtime-support). Use `docker build --pull` when a
tagged parent image must be refreshed. An unchanged build context produces the same Promptfoo
version.

To refresh Alpine packages even when the parent image is unchanged, change the
`OS_PACKAGE_REFRESH` build argument on each rebuild:

```sh
docker build --pull --build-arg OS_PACKAGE_REFRESH="$(date +%s)" -t promptfoo:custom .
```

Custom Dockerfiles that bake Promptfoo into another base image should identify themselves so update
notices do not suggest a host-level `npm` or `npx` command:

```dockerfile
ENV PROMPTFOO_RUNNING_IN_DOCKER=1
ENV PROMPTFOO_OFFICIAL_DOCKER_IMAGE=0
```

If your Dockerfile derives from the official Promptfoo image, reset the upstream-image marker while
keeping container detection enabled. This prevents update notices from suggesting that users replace
your customized image with the upstream image:

```dockerfile
FROM ghcr.io/promptfoo/promptfoo:latest
ENV PROMPTFOO_OFFICIAL_DOCKER_IMAGE=0
```

Existing derived images that inherit the marker receive safe fallback guidance to refresh the
Promptfoo base, rebuild the customized image, and then redeploy it.

### 3. Run the Custom Docker Container

Use the same `docker run` command as in Method 1, but replace the image name:

```bash
docker run -d \
  --name promptfoo_custom_container \
  -p 127.0.0.1:3000:3000 \
  -v "$PWD/promptfoo_data":/home/promptfoo/.promptfoo \
  promptfoo:custom
```

Remember to include the volume mount (`-v`) for data persistence.

## Configuring the CLI

Sharing uploads evaluation records, which can include prompts, responses, variables, and grading details. Run the evaluation without sharing first, then check the upload destination deliberately. If a saved Cloud credential or process-level `PROMPTFOO_API_KEY` is active, Cloud takes priority over self-hosted sharing URLs. Do not assume setting those URLs redirects an enabled Cloud account.

For a loopback-only instance, after confirming Cloud is disabled for this CLI process and no `PROMPTFOO_API_KEY` is present:

```sh
export PROMPTFOO_REMOTE_API_BASE_URL=http://127.0.0.1:3000
export PROMPTFOO_REMOTE_APP_BASE_URL=http://127.0.0.1:3000
promptfoo eval -c promptfooconfig.yaml --no-share
# Review the locally stored results and intended recipient before this upload.
promptfoo share
```

`promptfoo auth logout` clears saved Cloud credentials; it does not remove a `PROMPTFOO_API_KEY` supplied by the shell or deployment. Use HTTPS and an authenticated, access-controlled endpoint for a remote instance. `PROMPTFOO_DISABLE_SHARING=true` prevents sharing, including an intentional `promptfoo share`.

Alternatively, a trusted configuration can set the self-hosted URLs. The `sharing` object itself enables sharing unless `--no-share` overrides it:

```yaml title="promptfooconfig.yaml"
sharing:
  apiBaseUrl: http://127.0.0.1:3000
  appBaseUrl: http://127.0.0.1:3000
prompts:
  - 'Synthetic fixture'
providers:
  - echo
tests:
  - assert:
      - type: equals
        value: 'Synthetic fixture'
```

### Configuration Priority

The upload API destination uses this order:

1. The enabled Cloud API host, if a Cloud credential is active.
2. `sharing.apiBaseUrl` from the evaluation configuration.
3. `PROMPTFOO_REMOTE_API_BASE_URL`.
4. The default Promptfoo API URL.

The displayed link can also be affected by `PROMPTFOO_REMOTE_APP_BASE_URL`, so it does not by itself prove where the upload went. Check the API destination before sharing.

### Expected URL Format

A self-hosted upload uses `/api/eval`, and its share link uses `/eval/?evalId={evalId}` when a custom self-hosted view URL is configured. For the loopback example, the API endpoint is `http://127.0.0.1:3000/api/eval`.

For direct chunked uploads, send the v4 payload to `POST /api/eval` with `config`, `results: []`, and `prompts` containing complete metrics for each prompt. Then append scored rows with `POST /api/eval/{id}/results`. Send complete rows, such as the `results.results` entries of a JSON export: the endpoint accepts rows without `prompt`, `testCase`, and `provider`, but the eval then fails to load. Appending rows preserves the stored prompt metrics. Summaries of legacy v3 evals omit appended rows.

## Advanced Configuration

### Eval Storage Path

By default, promptfoo stores its SQLite database (`promptfoo.db`) in `/home/promptfoo/.promptfoo` _inside the container_. Ensure this directory is mapped to persistent storage using volumes (as shown in the Docker and Docker Compose examples) to save your evals across container restarts.

By default, promptfoo externalizes large binary outputs (for example, images/audio) to the local filesystem under `/home/promptfoo/.promptfoo/blobs` and replaces inline base64 with lightweight references. To keep media inline (legacy behavior), set `PROMPTFOO_INLINE_MEDIA=true`. Make sure your volume mapping includes `/home/promptfoo/.promptfoo/blobs` so media persists across restarts.

`PROMPTFOO_MEDIA_PATH` applies only to legacy `storageRef` media, which defaults to `/home/promptfoo/.promptfoo/media`; it does not move the `blobs` directory. Set it before media storage is first used: that location stays fixed for the process.

### Custom Config Directory

You can override the default internal configuration directory (`/home/promptfoo/.promptfoo`) using the `PROMPTFOO_CONFIG_DIR` environment variable. If set, promptfoo uses this path _inside the container_ for both configuration files and the `promptfoo.db` database. You still need to map this custom path to a persistent volume.

**Example:** Store data in `/app/data` inside the container, mapped to `./my_custom_data` on the host.

```bash
# Create host directory
mkdir -p ./my_custom_data

# Run container
docker run -d --name promptfoo_container -p 127.0.0.1:3000:3000 \
  -v "$PWD/my_custom_data":/app/data \
  -e PROMPTFOO_CONFIG_DIR=/app/data \
  ghcr.io/promptfoo/promptfoo:latest
```

### Provider Customization

Customize the provider choices displayed in the eval creator UI. This is a UI preference, not a server-side provider allowlist or authorization control: API clients can still submit other provider configurations.

Place a `ui-providers.yaml` file in your `.promptfoo` directory (same location as `promptfoo.db`). When a valid nonempty provider list is loaded, the UI uses those choices. A malformed or empty configuration can fall back to defaults.

**Example configuration:**

```yaml title="ui-providers.yaml"
providers:
  # Simple provider IDs
  - openai:gpt-6-luna
  - anthropic:messages:claude-sonnet-5

  # With labels and defaults
  - id: openai:gpt-6-luna
    label: Approved model
    config:
      max_completion_tokens: 4096

  # Custom HTTP provider with env var credentials
  - id: 'https://gateway.example.invalid/v1'
    label: Verified internal gateway
    config:
      method: POST
      headers:
        Authorization: 'Bearer {{ env.INTERNAL_API_KEY }}'
```

**Docker deployment:**

```bash
docker run -d \
  --name promptfoo_container \
  -p 127.0.0.1:3000:3000 \
  -v "$PWD/promptfoo_data":/home/promptfoo/.promptfoo \
  -e INTERNAL_API_KEY \
  ghcr.io/promptfoo/promptfoo:latest

# Place ui-providers.yaml in ./promptfoo_data/
cp ui-providers.yaml ./promptfoo_data/
```

**Kubernetes ConfigMap:**

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: promptfoo-providers
data:
  ui-providers.yaml: |
    providers:
      - openai:gpt-6-luna
      - anthropic:messages:claude-sonnet-5
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: promptfoo
spec:
  template:
    spec:
      containers:
        - name: promptfoo
          image: ghcr.io/promptfoo/promptfoo:latest
          volumeMounts:
            - name: config
              mountPath: /home/promptfoo/.promptfoo/ui-providers.yaml
              subPath: ui-providers.yaml
      volumes:
        - name: config
          configMap:
            name: promptfoo-providers
```

:::info Behavior Changes

When `ui-providers.yaml` exists:

- The UI shows the configured provider choices; this does not restrict API requests.
- "Reference Local Provider" button hidden in eval creator
- Configuration is cached - restart required after changes: `docker restart promptfoo_container`

:::

:::caution Security - Credentials

Do not put credential values in `ui-providers.yaml`. A template keeps the value out of that source file but does not guarantee that resolved configuration, results, logs, or container inspection cannot expose it. Use only a verified destination and protect the server before supplying credentials:

```yaml
# ui-providers.yaml
providers:
  - id: 'https://gateway.example.invalid/v1'
    config:
      headers:
        Authorization: 'Bearer {{ env.INTERNAL_API_KEY }}'
```

```bash
# Pass via environment
docker run -e INTERNAL_API_KEY ...
```

For Kubernetes, use Secrets (not ConfigMaps) for sensitive data.

:::

**Configuration fields:**

```yaml
providers:
  - id: string # Required - Provider identifier
    label: string # Optional - Display name
    config: # Optional - Default settings
      temperature: number # 0.0-2.0
      max_tokens: number
      # HTTP providers
      method: string # POST, GET, etc.
      headers: object # Custom headers
      # Cloud providers
      region: string # AWS region, etc.
```

**Provider ID formats:**

- **OpenAI:** `openai:gpt-6-luna`
- **Anthropic:** `anthropic:messages:claude-sonnet-5`
- **AWS Bedrock:** `bedrock:us.anthropic.claude-sonnet-5`
- **Azure OpenAI:** `azure:responses:deployment-name`, `azure:chat:deployment-name`
- **Custom HTTP:** `http://your-api.com/v1` or `https://...`

See [Provider Documentation](/docs/providers/) for complete list.

**Troubleshooting:**

**Providers not updating:** Restart required after config changes.

```bash
docker restart promptfoo_container
# or: docker compose restart
# or: kubectl rollout restart deployment/promptfoo
```

**Providers missing:** Check logs for validation errors. Invalid provider configurations may be included in those logs, so restrict access and avoid copying raw logs into tickets:

```bash
docker logs promptfoo_container | grep "Invalid provider"
```

Common issues: missing `id` field, invalid provider ID format, YAML syntax errors.

**Config not detected:** Verify file location and permissions:

```bash
docker exec promptfoo_container ls -la /home/promptfoo/.promptfoo/
docker exec promptfoo_container test -r /home/promptfoo/.promptfoo/ui-providers.yaml
```

File must be named `ui-providers.yaml` or `ui-providers.yml` (case-sensitive on Linux).

## Deploying Behind a Reverse Proxy with Base Path

To serve Promptfoo at a URL prefix, add authentication and TLS at the proxy, keep the upstream inaccessible directly, rebuild the image with `VITE_PUBLIC_BASENAME`, and strip the prefix. The routing examples below do not configure authentication.

### Build the Image

```bash
docker build --build-arg VITE_PUBLIC_BASENAME=/promptfoo -t my-promptfoo .
```

### Nginx Configuration

```nginx
location /promptfoo/ {
    proxy_pass http://localhost:3000/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

### Traefik Configuration

```yaml
http:
  routers:
    promptfoo:
      rule: 'PathPrefix(`/promptfoo`)'
      middlewares:
        - strip-promptfoo
      service: promptfoo
  middlewares:
    strip-promptfoo:
      stripPrefix:
        prefixes:
          - '/promptfoo'
  services:
    promptfoo:
      loadBalancer:
        servers:
          - url: 'http://promptfoo:3000'
```

The `VITE_PUBLIC_BASENAME` build argument configures the frontend to use the correct paths for routing, API calls, and WebSocket connections.

## Specifications

### Client Requirements (Running `promptfoo` CLI)

- **OS**: Linux, macOS, Windows
- **CPU**: 2+ cores, 2.0GHz+ recommended
- **GPU**: Not required
- **RAM**: 4 GB+
- **Storage**: 10 GB+
- Install npm and a [supported Node.js version](/docs/installation#nodejs-runtime-support).

### Server Requirements (Hosting the Web UI/API)

The server component is optional; you can run evals locally or in CI/CD without it.

**Host Machine:**

- **OS**: Any OS capable of running Docker/Kubernetes
- **CPU**: 4+ cores recommended
- **RAM**: 8GB+ (16GB recommended for heavy use)
- **Storage**: 100GB+ recommended for container volumes and database (SSD recommended for database volume)

## Troubleshooting

### Lost Data After Container Restart

**Problem**: Evals disappear after `docker compose down` or container restarts.

**Solution**: This indicates missing or incorrect volume mapping. Ensure your `docker run` command or `docker-compose.yml` correctly maps a host directory or named volume to `/home/promptfoo/.promptfoo` (or your `PROMPTFOO_CONFIG_DIR` if set) inside the container. Review the `volumes:` section in the examples above.

### Results Not Appearing in Self-Hosted UI

An evaluation can exist in the local CLI database without being uploaded to the server. Confirm that the evaluation was written locally, that sharing is permitted, and that the intended API host is selected. An active Cloud credential takes priority over self-hosted sharing settings; `--no-share` prevents the evaluation command from uploading anywhere.

Only after reviewing the stored result and verifying the self-hosted recipient, use the explicit `promptfoo share` step in [Configuring the CLI](#configuring-the-cli). Protect the server and its database before uploading private results.

## See Also

- [Configuration Reference](../configuration/reference.md)
- [Command Line Interface](./command-line.md)
- [Sharing Results](./sharing.md)
