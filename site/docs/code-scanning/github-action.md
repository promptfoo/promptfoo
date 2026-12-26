---
title: GitHub Action
sidebar_label: GitHub Action
sidebar_position: 2
description: Configure the Promptfoo Code Scan Action, understand which repository content reaches the hosted scanner, and restrict exploration with a trusted config file.
---

# GitHub Action

Use the [Code Scan GitHub Action](/code-scanning/github-action/) to submit pull-request changes to a configured scanning service and report its findings.

By default, the Action sends changed-file diffs, repository metadata, optional PR context, and guidance, and enables a repository-rooted filesystem bridge through which the service can request additional files. There is no `diffs-only` Action input. To skip the bridge, supply a trusted `config-path` file containing `diffsOnly: true`; the diff still goes to the service. Keep credentials, `.env` files, and unrelated private material out of the checkout. Findings can be posted as PR comments.

<img src="/img/docs/code-scanning/github.png" alt="Code Scan Action results on PR" style={{borderRadius: '8px', border: '1px solid rgba(0,0,0,0.1)', boxShadow: '0 2px 8px rgba(0,0,0,0.08)'}} />
<br/>
<br/>

## Quick Start

The easiest way to get started is by installing the Promptfoo Scanner GitHub App:

1. **Install the GitHub App**: Go to [github.com/apps/promptfoo-scanner](https://github.com/apps/promptfoo-scanner) and install the app
2. **Select repositories**: Choose which repositories to enable scanning for
3. **Submit your email or sign in**: You'll be redirected to promptfoo.dev to either submit your email or sign in to your account (an account is not required—just a valid email address)
4. **Review the setup PR**: A pull request will be automatically opened in each repository you selected in step 2—it adds the Code Scan Action workflow to `.github/workflows/promptfoo-code-scan.yml`
5. **Merge the PR**: you can tweak the workflow configuration if desired, and merge when ready.

Once merged, the scanner will automatically run on future pull requests, posting review comments for any security issues found. The action runs the scanner with its bundled Node.js 24 runtime. For direct CLI steps, use Node.js `^24.15.0 || >=26` for full-repository scans. Diff-only scans also support Node.js `^22.22.2`. The [manual workflow](#workflow-configuration) sets up Node.js 24 before installing Promptfoo.

:::info
When using the GitHub App:

- Authentication is handled automatically with GitHub OIDC. No API key, token, or other configuration is needed.
- No Promptfoo Cloud account is needed—just a valid email address.
  :::

The action installs the scanner before requesting its short-lived OIDC token, so slow installs do not expire the token before scanning.

## Configuration

### Action Inputs

The Action exposes these inputs; CLI flags are not automatically Action inputs:

| Input               | Description                                                                                                                              | Default                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `api-host`          | Promptfoo API host URL                                                                                                                   | `https://api.promptfoo.app` |
| `min-severity`      | Minimum severity to report (`low`, `medium`, `high`, `critical`)                                                                         | `medium`                    |
| `minimum-severity`  | Alias for `min-severity`. Takes effect only when `min-severity` is unset; if both are set, `min-severity` wins and a warning is emitted. | None                        |
| `config-path`       | Path to an explicitly supplied scanner config file. Without it, the Action generates a temporary config with `diffsOnly: false`.         | Generated temporary config  |
| `guidance`          | Custom guidance to tailor the scan (see [CLI docs][1])                                                                                   | None                        |
| `guidance-file`     | Path to file containing custom guidance (see [CLI docs][1])                                                                              | None                        |
| `enable-fork-prs`   | Enable scanning PRs from forked repositories                                                                                             | `false`                     |
| `promptfoo-version` | Exact `promptfoo` CLI version to install for scanning (e.g. `0.121.0`). Ranges and dist-tags are rejected.                               | Version pinned at release   |
| `sarif-output-path` | Optional path to write SARIF output for GitHub Code Scanning                                                                             | None                        |

[1]: [More on custom guidance](/docs/code-scanning/cli#custom-guidance)

### Triggering Additional Scans

If you made changes to your PR and want to run another scan, you can trigger a new scan by commenting on the PR with `@promptfoo-scanner`.

### Fork Pull Requests

By default, code scanning is disabled for fork PRs. This is because any GitHub user can open a fork PR on public repositories.

To trigger a scan on a fork PR, a maintainer with `write` permissions on the repository can comment on the PR with `@promptfoo-scanner`.

To enable scanning of fork PRs by default, add `enable-fork-prs: true` to your workflow file (`.github/workflows/promptfoo-code-scan.yml` in the main branch):

```yaml
- name: Run Promptfoo Code Scan
  uses: promptfoo/code-scan-action@v0
  with:
    enable-fork-prs: true
```

### Examples

**Scan with custom severity threshold:**

```yaml
- name: Run Promptfoo Code Scan
  uses: promptfoo/code-scan-action@v0
  with:
    min-severity: medium # Report medium, high and critical issues (also the default when omitted)
```

Use either `guidance` or `guidance-file`. The action preserves whitespace in both inline guidance and file contents. An empty guidance string is omitted.

**Use custom guidance:**

```yaml
- name: Run Promptfoo Code Scan
  uses: promptfoo/code-scan-action@v0
  with:
    guidance: |
      Focus on the document ingestion flow.
      Treat any potential PII exposure as critical severity.
```

**Load custom guidance from a file:**

```yaml
- name: Run Promptfoo Code Scan
  uses: promptfoo/code-scan-action@v0
  with:
    guidance-file: ./promptfoo-scan-guidance.md
```

**Use config file:**

```yaml
- name: Run Promptfoo Code Scan
  uses: promptfoo/code-scan-action@v0
  with:
    config-path: ${{ runner.temp }}/promptfoo-code-scan.yaml
```

Create that file from trusted workflow content before the scan. When `config-path` is supplied, put severity and guidance in the file: the Action's severity and guidance inputs are used to generate its temporary default config and are not merged into an explicitly supplied file.

**Write SARIF output for GitHub Code Scanning:**

The action sets `sarif-path` only when a scan actually completes, so keep the upload step conditional. Intentionally skipped scans do not publish a clean Code Scanning result.

```yaml
- name: Run Promptfoo Code Scan
  id: promptfoo-code-scan
  uses: promptfoo/code-scan-action@v0
  with:
    sarif-output-path: promptfoo-code-scan.sarif

- name: Upload SARIF to GitHub Code Scanning
  if: ${{ steps.promptfoo-code-scan.outputs.sarif-path != '' }}
  uses: github/codeql-action/upload-sarif@54f647b7e1bb85c95cddabcd46b0c578ec92bc1a # v4.36.3
  with:
    sarif_file: ${{ steps.promptfoo-code-scan.outputs.sarif-path }}
    category: promptfoo-code-scan
```

### Configuration File

Pass the file's path through the `config-path` Action input. The Action does not auto-detect a repository config file. To restrict exploration, use a config whose contents a pull request cannot change, such as a file written from trusted workflow text into the runner's temporary directory. See the [CLI documentation](/docs/code-scanning/cli#configuration-file) for the schema.

```yaml
# Minimum severity level to report
minSeverity: medium

# Skip the filesystem bridge; the diff is still sent to the scanner.
diffsOnly: true

# Custom guidance to tailor the scan
guidance: |
  Focus on authentication and authorization vulnerabilities.
  Treat any PII exposure as high severity.
```

## Manual Installation

You can also install the action manually without the GitHub App. When using manual installation:

- Some features may not be available through the manual action installation, so the GitHub App is the recommended way to use the action
- PR comments appear to come from the generic `github-actions[bot]` instead of the official Promptfoo Scanner bot with the Promptfoo logo
- A Promptfoo Cloud account is required (rather than just a valid email address when using the GitHub App). You can [sign up or sign in here.](https://www.promptfoo.app/login)
- You'll need a [Promptfoo API token](https://www.promptfoo.app/api-tokens) for authentication

### Workflow Configuration

Add this workflow to your repository at `.github/workflows/promptfoo-code-scan.yml`:

```yaml
name: Promptfoo Code Scan

on:
  pull_request:
    types: [opened, ready_for_review, synchronize]

jobs:
  security-scan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      security-events: write

    steps:
      - name: Checkout code
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Set up Node.js
        uses: actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6
        with:
          node-version: '24'

      - name: Write trusted scanner configuration
        shell: bash
        run: |
          printf 'minimumSeverity: medium\ndiffsOnly: true\n' > "$RUNNER_TEMP/promptfoo-code-scan.yaml"

      - name: Run Promptfoo Code Scan
        id: promptfoo-code-scan
        uses: promptfoo/code-scan-action@v0
        env:
          PROMPTFOO_API_KEY: ${{ secrets.PROMPTFOO_API_KEY }}
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          config-path: ${{ runner.temp }}/promptfoo-code-scan.yaml
          sarif-output-path: promptfoo-code-scan.sarif
          # ... other configuration options...

      - name: Upload SARIF to GitHub Code Scanning
        if: ${{ steps.promptfoo-code-scan.outputs.sarif-path != '' }}
        uses: github/codeql-action/upload-sarif@54f647b7e1bb85c95cddabcd46b0c578ec92bc1a # v4.36.3
        with:
          sarif_file: ${{ steps.promptfoo-code-scan.outputs.sarif-path }}
          category: promptfoo-code-scan
```

The example pins the third-party actions to full commit SHAs with version comments. Tags such as `v0` are convenient but mutable; a commit SHA is the only immutable reference. For maximum assurance, pin `promptfoo/code-scan-action` the same way — resolve a release tag to its commit with `gh api repos/promptfoo/code-scan-action/commits/<tag> --jq .sha` and use `uses: promptfoo/code-scan-action@<full-commit-sha> # <tag>`.

The Action attempts a separate `git fetch` for the base branch. For a private repository, ensure the required base reference is available before removing checkout credentials; an unauthenticated fetch can fail. Do not leave a reusable token in the scanned repository merely to make that fetch work.

## Supply Chain Security

The hardening below applies to code-scan-action releases after v0.1.8; earlier releases resolve `promptfoo@latest` at runtime and predate the provenance attestation.

- The action installs an exact, release-pinned version of the `promptfoo` CLI with npm lifecycle scripts disabled (`--ignore-scripts`); it does not resolve `promptfoo@latest` at runtime. Use the `promptfoo-version` input to override the pin with another exact version.
- The `dist/` bundle and `action.yml` committed to [promptfoo/code-scan-action](https://github.com/promptfoo/code-scan-action) are built and exported by the promptfoo monorepo release workflow, which publishes a signed build-provenance attestation for the exact artifact bytes. Verify a checkout with `gh attestation verify dist/index.js --repo promptfoo/promptfoo --signer-workflow promptfoo/promptfoo/.github/workflows/release-please.yml --source-ref refs/heads/main` (and likewise for `action.yml`).
- The scanner install strips npm config and `NODE_OPTIONS` from its environment and isolates its npm config files, but a step that runs pull-request-controlled code earlier in the same job (such as `npm ci` or a build) can persist state — `$GITHUB_PATH`, `$GITHUB_ENV`, or `$HOME` writes — that later steps inherit, and it already runs with the job's token. Keep the scan in a job that only checks out and scans the PR; run untrusted build steps in a separate job.

## See Also

- [Code Scanning Overview](./index.md)
- [VS Code Extension](./vscode-extension.md)
- [CLI Command](./cli.md)
- [Promptfoo Scanner GitHub App](https://github.com/apps/promptfoo-scanner)
- [Promptfoo Code Scan Action on GitHub](https://github.com/promptfoo/code-scan-action)
