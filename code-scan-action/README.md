# Promptfoo Code Scan GitHub Action

Run a hosted Promptfoo code scan for LLM-related security findings on pull requests.

## About Code Scanning

Promptfoo Code Scanning uses AI agents to identify possible LLM-related vulnerabilities in a codebase. Review each finding and suggested fix against the application before merging.

The scanner examines code changes for common LLM security risks including prompt injection, PII exposure, and excessive agency. Rather than just analyzing the surface-level diff, it traces data flows deep into your codebase to understand how user inputs reach LLM prompts, how outputs are used, and what capabilities your LLM has access to.

After scanning, the action posts findings with severity levels and suggested fixes as PR review comments.

To also surface findings in GitHub Code Scanning, configure `sarif-output-path` and upload the generated file with `github/codeql-action/upload-sarif`.

By default, the Action generates a configuration with `diffsOnly: false`. The hosted scanning service can then request files from the checked-out repository through the filesystem bridge, including files outside the pull request diff. To skip that bridge, supply a trusted configuration file through the Action's `config-path` input with `diffsOnly: true`, or invoke the CLI directly with `--diffs-only`. Both modes still send diffs and repository metadata to the scanning service. For exploration mode, use a clean checkout containing only content you are authorized to send to Promptfoo; keep `.env` files, untracked secrets, and other private material out of the job. Disable persisted checkout credentials so the GitHub token is not left in `.git/config`:

```yaml
- uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
  with:
    persist-credentials: false
```

## Quick Start

**Recommended:** For the easiest setup, install the [Promptfoo Scanner GitHub App](https://github.com/apps/promptfoo-scanner) to create a setup pull request:

1. Go to [github.com/apps/promptfoo-scanner](https://github.com/apps/promptfoo-scanner) and install the app
2. Select which repositories to enable scanning for
3. Submit your email or sign in (a separate Promptfoo Cloud account is not required)
4. Review and merge the setup PR that's automatically opened in your repository

Once merged, the scanner will automatically run on future pull requests. Authentication is handled automatically with GitHub OIDC—no API key needed.

The action installs the scanner before requesting its short-lived OIDC token, so slow installs do not expire the token before scanning.

The action runs the scanner with its bundled Node.js 24 runtime. For direct CLI steps, use Node.js `^24.15.0 || >=26` for full-repository scans. Diff-only scans also support Node.js `^22.22.2`. Set up Node.js before installing Promptfoo.

```yaml
- name: Set up Node.js
  uses: actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6
  with:
    node-version: '24'
```

**[Read the full documentation →](https://promptfoo.dev/docs/code-scanning/github-action)** for configuration options, manual installation, and more.

Use either `guidance` for inline scan instructions or `guidance-file` to read them from a file. The action preserves whitespace in both.

## Fork Pull Requests

Fork pull request scanning is disabled by default for `pull_request` workflows. A maintainer can trigger a fork PR scan through the Promptfoo Scanner comment flow, or you can opt in to scanning fork PRs automatically:

Only enable this for fork content you are authorized to send to the hosted scanner. Keep untrusted code execution in a separate job and review the workflow's permissions.

```yaml
- name: Run Promptfoo Code Scan
  id: promptfoo-code-scan
  uses: promptfoo/code-scan-action@v0
  with:
    enable-fork-prs: true
```

## SARIF Output

Grant `security-events: write` in the workflow job permissions, then upload the generated file.
The action sets `sarif-path` only when a scan actually completes, so keep the upload step conditional:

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

Full scans can share eligible committed text files from the compared revision with the hosted scanner. Set `diffsOnly: true` in the file selected by `config-path` to share only the Git diff.

## Supply Chain Security

The hardening below applies to releases after v0.1.8; earlier releases resolve `promptfoo@latest` at runtime and predate the provenance attestation.

- **Pinned scanner install.** The action installs an exact, release-pinned version of the `promptfoo` CLI with npm lifecycle scripts disabled (`--ignore-scripts`); it does not resolve `promptfoo@latest` at runtime. Use the `promptfoo-version` input (exact versions only) to override the pin.
- **Pin by commit SHA for maximum assurance.** Version tags like `v0` and `v0.1.8` are managed by release automation and, like all git tags, are not cryptographically immutable — only a full commit SHA is. Resolve a release tag to its commit and pin that:

  ```bash
  release_tag='REPLACE_WITH_TAG'
  gh api "repos/promptfoo/code-scan-action/commits/${release_tag}" --jq '.sha'
  ```

  ```yaml
  uses: promptfoo/code-scan-action@<full-commit-sha> # <tag>
  ```

- **Verify build provenance.** The committed `dist/` bundle and the `action.yml` that selects the entrypoint are built and exported by the [promptfoo monorepo release workflow](https://github.com/promptfoo/promptfoo/blob/main/.github/workflows/release-please.yml), which publishes a signed build-provenance attestation for the exact artifact bytes. Verify a checkout of this repository with:

  ```bash
  gh attestation verify dist/index.js --repo promptfoo/promptfoo --signer-workflow promptfoo/promptfoo/.github/workflows/release-please.yml --source-ref refs/heads/main
  gh attestation verify action.yml --repo promptfoo/promptfoo --signer-workflow promptfoo/promptfoo/.github/workflows/release-please.yml --source-ref refs/heads/main
  ```

  Additionally, every release PR in this repository is validated by a workflow that rebuilds `dist/` from the pinned monorepo source commit and fails on any byte difference.

- **Don't run untrusted PR code before the scan in the same job.** The scanner install strips npm config and `NODE_OPTIONS` from its environment and isolates its npm config files, but a step that executes pull-request-controlled code earlier in the same job (for example `npm ci` or a build) can persist state — `$GITHUB_PATH`, `$GITHUB_ENV`, or `$HOME` writes — that later steps inherit, and such a step already runs with the job's token. Keep the scan in a job that only checks out the PR and scans it, or run untrusted build steps in a separate job.

## Contributing

Please note that this is a release-only repository. To contribute, refer to the [associated directory](https://github.com/promptfoo/promptfoo/tree/main/code-scan-action) in the main promptfoo repository.

## License

MIT
