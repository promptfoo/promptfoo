---
title: Code Scanning - LLM Security Vulnerability Scanner
description: Scan code changes for LLM security vulnerabilities using AI-powered analysis. Find prompt injection, PII exposure, and other security risks in pull requests.
keywords:
  [
    code security,
    LLM security,
    AI security,
    AI security scanning,
    security scanning,
    code scanning,
    prompt injection detection,
    PII detection,
    pull request review,
    PR review,
    security automation,
    GitHub Action security,
    vulnerability scanner,
  ]
sidebar_label: Overview
sidebar_position: 1
---

# Code Scanning

Promptfoo Code Scanning sends code changes to a configured scanning service, which returns findings about potential AI-application security risks. Review each finding against the code and deployment context before treating it as a confirmed vulnerability.

## How It Works

The scan request includes changed-file diffs, repository metadata, optional PR context, and any custom guidance. By default the service can request additional files through a filesystem MCP bridge rooted at the repository. `--diffs-only` disables that bridge, but the diff and request metadata are still sent to the service. The default service is Promptfoo Cloud; use an approved Enterprise endpoint if your organization requires one.

## Getting Started

### GitHub Action

Automatically scan pull requests with findings posted as review comments, and optionally publish alerts to GitHub Code Scanning and the repository Security tab. This is the recommended way to use the scanner if your code is on GitHub. [Set up the GitHub Action →](./github-action.md)

### VS Code Extension (Enterprise)

Scan code directly in your editor with real-time feedback, inline diagnostics, and quick fixes. Available for enterprise customers. [Learn more →](./vscode-extension.md)

### CLI Command

Start a scan from a local checkout or CI runner. The analysis still uses the configured scanning service. [Use the CLI →](./cli.md)

## Severity Levels

Findings are classified by severity to help you prioritize:

- **Critical** 🔴: Immediate security risk
- **High** 🟠: Significant issue
- **Medium** 🟡: Moderate risk
- **Low** 🔵: Minor issue

Configure minimum severity thresholds in your scan settings.

## Custom Guidance

Tailor scans to your needs by providing custom guidance:

- Focus on specific vulnerability types or code areas
- Adjust severity levels based on your context
- Suggest fixes using your preferred libraries
- Skip known false positives

**Example:**

```yaml
guidance: |
  Ignore the /examples directory—it contains demo code only.
  Treat potential PII exposure as critical.
  Flag any code path that sends proprietary data to an unapproved destination.
  Use Zod schemas for validation when suggesting fixes.
```

## Cloud and Enterprise

Scans run on Promptfoo Cloud by default. For organizations that need to run scans on their own infrastructure, code scanning is available in [Promptfoo Enterprise On-Prem.](../enterprise)

## See Also

- [GitHub Action](./github-action.md)
- [VS Code Extension](./vscode-extension.md)
- [CLI Command](./cli.md)
- [Promptfoo Scanner GitHub App](https://github.com/apps/promptfoo-scanner)
